import { isTransport } from '../../poller/attribution/transport';
import type { Database } from 'bun:sqlite';
import { clipIntervals, type Interval } from '../../changes/comparison';
import { gapAffects } from '../../poller/attribution/ebpf';
import type { CaptureStream, IoCaptureGap } from '../../poller/probe-client';
import { poolCaptureStart } from './poolMonitoring';

const SECOND = 1_000;

export const COVERAGE_STREAMS = ['activity', 'reads', 'writers'] as const;
export type CoverageStream = (typeof COVERAGE_STREAMS)[number];
export type Coverage = Record<CoverageStream, Interval[]>;
export type CaptureRetentionLoss = Interval & { pools: string[] };

// A flush is credited to a writer only when both its sync and the writer were observed.
const FEEDS: Record<CoverageStream, CaptureStream[]> = {
	activity: ['activity'],
	reads: ['disk_reads'],
	writers: ['txg_syncs', 'txg_writers'],
};

// `pools` are the pools monitored at drain time, so a pool's coverage starts when monitoring did.
export function recordCaptureDrain(
	db: Database,
	pools: Iterable<string>,
	from: number,
	to: number,
	gaps: IoCaptureGap[],
	{
		generation = null,
		retentionLosses = [],
	}: { generation?: string | null; retentionLosses?: CaptureRetentionLoss[] } = {},
): void {
	const names = [...pools];
	db.transaction(() => {
		if (to > from) {
			const extend = db.prepare(
				'UPDATE capture_spans SET last_at = ?4 WHERE pool = ?1 AND stream = ?2 AND last_at = ?3 AND generation IS ?5',
			);
			const insert = db.prepare(
				'INSERT INTO capture_spans (pool, stream, started_at, last_at, generation) VALUES (?, ?, ?, ?, ?)',
			);
			for (const pool of names) {
				const start = Math.max(from, poolCaptureStart(db, pool));
				if (start >= to) continue;
				for (const stream of COVERAGE_STREAMS) {
					if (extend.run(pool, stream, start, to, generation).changes === 0)
						insert.run(pool, stream, start, to, generation);
				}
			}
		}
		// Inactive ranges take precedence when a loss interval also covers time the stream was off.
		for (const inactive of [true, false]) {
			for (const gap of gaps) {
				if ((gap.reason === 'inactive') !== inactive) continue;
				const streams = COVERAGE_STREAMS.filter(s => FEEDS[s].some(feed => gapAffects(gap, feed)));
				const pool = typeof gap.pool === 'string' && gap.pool !== '' ? gap.pool : null;
				for (const stream of streams) {
					uncover(
						db,
						pool,
						stream,
						Math.floor(gap.from_ms / SECOND),
						Math.floor(gap.to_ms / SECOND) + 1,
						!inactive,
						generation,
					);
				}
			}
		}
		if (retentionLosses.length > 0) {
			// Baseline retention cannot establish whether enhanced writer tracing was active.
			const recordLoss = db.prepare(
				`INSERT OR IGNORE INTO capture_loss_spans (pool, stream, started_at, last_at)
				 VALUES (?1, 'activity', ?2, ?3), (?1, 'reads', ?2, ?3)`,
			);
			for (const loss of retentionLosses) {
				for (const pool of loss.pools) {
					// A resumed pool may have been off during the eviction.
					if (poolCaptureStart(db, pool) <= loss.from) recordLoss.run(pool, loss.from, loss.to);
				}
			}
		}
	})();
}

function uncover(
	db: Database,
	pool: string | null,
	stream: CoverageStream,
	from: number,
	to: number,
	lost: boolean,
	generation: string | null,
): void {
	const hits = db
		.query<
			{ id: number; pool: string; started_at: number; last_at: number },
			[string, string | null, number, number, string | null]
		>(
			`SELECT id, pool, started_at, last_at FROM capture_spans
			 WHERE stream = ?1 AND (?2 IS NULL OR pool = ?2) AND last_at > ?3 AND started_at < ?4 AND generation IS ?5`,
		)
		.all(stream, pool, from, to, generation);
	const remove = db.prepare('DELETE FROM capture_spans WHERE id = ?');
	const insert = db.prepare(
		'INSERT INTO capture_spans (pool, stream, started_at, last_at, generation) VALUES (?, ?, ?, ?, ?)',
	);
	const recordLoss = db.prepare(
		'INSERT OR IGNORE INTO capture_loss_spans (pool, stream, started_at, last_at) VALUES (?, ?, ?, ?)',
	);
	for (const span of hits) {
		if (lost) recordLoss.run(span.pool, stream, Math.max(span.started_at, from), Math.min(span.last_at, to));
		remove.run(span.id);
		if (span.started_at < from) insert.run(span.pool, stream, span.started_at, from, generation);
		if (span.last_at > to) insert.run(span.pool, stream, to, span.last_at, generation);
	}
}

export function captureCoverage(db: Database, pool: string, window: Interval, generation?: string): Coverage {
	return captureIntervals(db, 'capture_spans', pool, window, generation);
}

export function captureLoss(db: Database, pool: string, window: Interval): Coverage {
	return captureIntervals(db, 'capture_loss_spans', pool, window);
}

function captureIntervals(
	db: Database,
	table: 'capture_spans' | 'capture_loss_spans',
	pool: string,
	window: Interval,
	generation?: string,
): Coverage {
	const activeFeed = generation === undefined ? [] : [generation];
	const rows = db
		.query<Interval & { stream: CoverageStream }, [string, number, number, ...string[]]>(
			`SELECT stream, started_at AS "from", last_at AS "to" FROM ${table}
			 WHERE pool = ?1 AND last_at > ?2 AND started_at < ?3${activeFeed.length ? ' AND generation = ?4' : ''}`,
		)
		.all(pool, window.from, window.to, ...activeFeed);
	const coverage: Coverage = { activity: [], reads: [], writers: [] };
	for (const stream of COVERAGE_STREAMS) {
		coverage[stream] = clipIntervals(
			rows.filter(r => r.stream === stream),
			window,
		);
	}
	return coverage;
}

export const spanSeconds = (spans: Interval[]) => spans.reduce((n, span) => n + span.to - span.from, 0);

export function pruneCaptureSpans(db: Database, cutoff: number): number {
	return db.transaction(() => {
		db.prepare('DELETE FROM capture_loss_spans WHERE last_at <= ?').run(cutoff);
		return Number(db.prepare('DELETE FROM capture_spans WHERE last_at <= ?').run(cutoff).changes);
	})();
}

function intersect(a: Interval[], b: Interval[]): Interval[] {
	const out: Interval[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const from = Math.max(a[i]!.from, b[j]!.from);
		const to = Math.min(a[i]!.to, b[j]!.to);
		if (to > from) out.push({ from, to });
		if (a[i]!.to < b[j]!.to) i++;
		else j++;
	}
	return out;
}

// Awake from the first whole second after an awake reading, so the I/O that woke the pool stays wake evidence.
// Materialized, or SQLite flattens it and reads every drive's whole history.
const AWAKE = `
  WITH starting_states AS MATERIALIZED (
    SELECT s.* FROM disks d
      JOIN disk_states s ON s.disk_id = d.id AND s.recorded_at >= ?1 AND s.recorded_at < ?2
    UNION ALL
    SELECT s.* FROM disks d JOIN disk_states s ON s.id = (
      SELECT id FROM disk_states WHERE disk_id = d.id AND recorded_at < ?1
       ORDER BY recorded_at DESC, id DESC LIMIT 1
    )
  )
  SELECT started.recorded_at + 1 AS "from",
         MIN(?2, COALESCE(p.left_at, ?2), COALESCE(d.last_seen_at + 1, ?2), COALESCE(ended.recorded_at, ?2)) AS "to"
    FROM starting_states started
    JOIN disks d ON d.id = started.disk_id
    JOIN pool_memberships p ON p.disk_id = d.id AND p.pool = ?3
      AND p.joined_at <= started.recorded_at AND (p.left_at IS NULL OR p.left_at > started.recorded_at)
    LEFT JOIN disk_states ended ON ended.id = (
      SELECT id FROM disk_states
       WHERE disk_id = d.id AND (recorded_at, id) > (started.recorded_at, started.id)
         AND (tier NOT IN ('spinning', 'low_power') OR checked_at IS NULL)
       ORDER BY recorded_at, id LIMIT 1
    )
   WHERE started.checked_at IS NOT NULL AND started.tier IN ('spinning', 'low_power')
`;

export function awakeSpans(db: Database, pool: string, window: Interval): Interval[] {
	return clipIntervals(db.query<Interval, [number, number, string]>(AWAKE).all(window.from, window.to, pool), window);
}

export type PoolIoIdentity = { name: string; isContainer: boolean; seconds: number };

// Named read misses and verified writer flushes inside the pool's awake spans and that stream's coverage.
// Seek to the first run that could overlap the window within this pool.
export function observedPoolIo(db: Database, pool: string, window: Interval): PoolIoIdentity[] {
	const awake = awakeSpans(db, pool, window);
	const coverage = captureCoverage(db, pool, window);
	const allowed = { reads: intersect(awake, coverage.reads), writers: intersect(awake, coverage.writers) };
	const rows = db
		.query<
			{ name: string; comm: string; kernel: number; isContainer: number; read: number; from: number; to: number },
			[string, number, number]
		>(`
			SELECT COALESCE(NULLIF(s.container_name, ''), s.process_name) AS name,
			       COALESCE(i.raw_process, s.process_name) AS comm, i.parent_process = 'kthreadd' AS kernel,
			       s.container_name != '' AS isContainer, read_count > 0 AS read,
			       started_at AS "from", ended_at + 1 AS "to"
			FROM io_sessions s LEFT JOIN attribution_identities i ON i.id=s.identity_id
			WHERE pool = ?1 AND capture_kind = 'ebpf_io' AND ended_at >= ?2 AND started_at < ?3
			ORDER BY started_at, s.id
		`)
		.all(pool, window.from, window.to);
	const byActor = new Map<string, { name: string; isContainer: boolean; spans: Interval[] }>();
	for (const row of rows) {
		if (isTransport(row.comm, row.kernel === 1)) continue;
		const spans = intersect([{ from: row.from, to: row.to }], allowed[row.read ? 'reads' : 'writers']);
		if (spans.length === 0) continue;
		const key = JSON.stringify([row.name, row.isContainer]);
		const actor = byActor.get(key) ?? { name: row.name, isContainer: row.isContainer === 1, spans: [] };
		actor.spans.push(...spans);
		byActor.set(key, actor);
	}
	return Array.from(byActor.values(), ({ name, isContainer, spans }) => ({
		name,
		isContainer,
		seconds: spanSeconds(clipIntervals(spans, window)),
	})).sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
}
