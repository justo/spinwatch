import type { Database } from 'bun:sqlite';
import { platterSpans, type PlatterSpan } from '../../../db/queries/platterSpans';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { stayedAwake } from './driveNeverSleeps';

// A drive set to spin down after N quiet minutes whose platter never went N
// minutes without work in the last day (#226). The verdict is the measurement;
// the configured N only says how long a gap it needed.
// UNVALIDATED(#229): that a quiet diskstats window is a quiet drive. SMART and
// temperature reads bypass diskstats, so if they reset the standby timer this
// reads the gap as long enough and stays silent on a drive that cannot sleep.
const WINDOW_SECONDS = 24 * 3600;
const MIN_SAMPLED_SHARE = 0.9;
const BOUND_SLACK_SECONDS = 60;

type Candidate = { diskId: number; name: string; pool: string; minutes: number };
type Bound = { at: number; by: string | null };

export const quietGapShortRule: AlertRule = {
	id: 'quiet_gap_short',
	evaluate(ctx: AlertContext): RuleDraft[] {
		const monitored = monitoredPools(ctx.db);
		const from = ctx.now - WINDOW_SECONDS;
		const rows = ctx.db
			.prepare(`
        SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool,
               d.hdd_standby AS hdd_standby
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
        WHERE pm.joined_at <= ?
      `)
			.all(from) as { disk_id: number; name: string; pool: string; hdd_standby: string | null }[];

		const drafts: RuleDraft[] = [];
		for (const r of rows) {
			if (r.pool !== '' && !monitored.has(r.pool)) continue;
			const minutes = standbyMinutes(r.hdd_standby);
			if (minutes === null) continue;
			const draft = evaluateDisk(ctx.db, { diskId: r.disk_id, name: r.name, pool: r.pool, minutes }, from, ctx.now);
			if (draft) drafts.push(draft);
		}
		return drafts;
	},
};

function standbyMinutes(value: string | null): number | null {
	if (value === null || !/^\d+$/.test(value)) return null;
	const minutes = Number(value);
	return minutes > 0 ? minutes : null;
}

// Whether this rule raises for the drive, for a rule that defers to it.
export function quietGapShort(db: Database, diskId: number, now: number): boolean {
	const row = db.prepare('SELECT hdd_standby FROM disks WHERE id = ?').get(diskId) as {
		hdd_standby: string | null;
	} | null;
	const minutes = standbyMinutes(row?.hdd_standby ?? null);
	if (minutes === null) return false;
	return evaluateDisk(db, { diskId, name: '', pool: '', minutes }, now - WINDOW_SECONDS, now) !== null;
}

function evaluateDisk(db: Database, c: Candidate, from: number, now: number): RuleDraft | null {
	if (!stayedAwake(db, c.diskId, from, now)) return null;
	const spans = platterSpans(db, c.diskId, from, now);
	const clipped = (s: PlatterSpan) => Math.min(s.endedAt, now) - Math.max(s.startedAt, from);
	const sampled = spans.reduce((sum, s) => sum + clipped(s), 0);
	if (sampled < MIN_SAMPLED_SHARE * WINDOW_SECONDS) return null;

	let longest = -1;
	for (let i = 0; i < spans.length; i++) {
		if (spans[i]!.kind === 'quiet' && (longest < 0 || clipped(spans[i]!) > clipped(spans[longest]!))) longest = i;
	}
	const gapSeconds = longest < 0 ? 0 : clipped(spans[longest]!);
	if (gapSeconds >= c.minutes * 60) return null;

	const gap = longest < 0 ? null : spans[longest]!;
	const before = gap ? adjacentBusy(spans[longest - 1], gap.startedAt, 'end') : null;
	const after = gap ? adjacentBusy(spans[longest + 1], gap.endedAt, 'start') : null;
	const bounds = [before, after]
		.filter((b): b is number => b !== null)
		.map(at => ({ at, by: culprit(db, c.pool, at) }));
	const tz = nasTimezone(db);

	return {
		key: `disk:${c.diskId}`,
		severity: 'warn',
		title: 'Never quiet long enough to sleep',
		detail: `Configured to spin down after ${c.minutes} min of quiet. ${gapSentence(gapSeconds, bounds, tz)}`,
		diskId: c.diskId,
		pool: c.pool || null,
		surface: 'inline',
		context: {
			disk_id: c.diskId,
			hdd_standby_minutes: c.minutes,
			longest_quiet_seconds: gapSeconds,
			gap_from: gap ? Math.max(gap.startedAt, from) : null,
			gap_to: gap ? Math.min(gap.endedAt, now) : null,
			bounds,
		},
	};
}

// A neighbour across unsampled time did not bound the gap; we did not look.
function adjacentBusy(span: PlatterSpan | undefined, edge: number, side: 'start' | 'end'): number | null {
	if (!span || span.kind !== 'busy') return null;
	const at = side === 'end' ? span.endedAt : span.startedAt;
	return at === edge ? at : null;
}

// Who was doing I/O on the pool around a busy edge. Writes reach the platter
// within a txg; a read may have been served from ARC, so writers rank first.
function culprit(db: Database, pool: string, at: number): string | null {
	if (pool === '') return null;
	const session = db
		.prepare(
			`SELECT COALESCE(NULLIF(container_name, ''), process_name) AS name FROM io_sessions
        WHERE pool = ? AND started_at <= ? AND ended_at >= ?
        ORDER BY write_count DESC, read_count DESC LIMIT 1`,
		)
		.get(pool, at + BOUND_SLACK_SECONDS, at - BOUND_SLACK_SECONDS) as { name: string } | null;
	if (session) return session.name;
	const span = db
		.prepare(
			`SELECT kind FROM maintenance_spans
        WHERE pool = ? AND started_at <= ? AND COALESCE(ended_at, last_seen_at) >= ? LIMIT 1`,
		)
		.get(pool, at + BOUND_SLACK_SECONDS, at - BOUND_SLACK_SECONDS) as { kind: string } | null;
	return span ? `a ZFS ${span.kind}` : null;
}

function gapSentence(gapSeconds: number, bounds: Bound[], tz: string | null): string {
	if (gapSeconds === 0) return 'In the last 24h it never went a full poll interval without disk I/O.';
	const minutes = Math.max(1, Math.round(gapSeconds / 60));
	const lead = `Its longest quiet gap in the last 24h was ${minutes} min`;
	if (bounds.length === 0) return `${lead}.`;
	const named = bounds.map(b => `${b.by ?? 'unattributed I/O'} at ${clock(b.at, tz)}`);
	return `${lead}, bounded by ${named.join(' and ')}.`;
}

// The NAS's own zone, as the scheduled-task registry reports it; UTC, labelled,
// when that has never been read.
function nasTimezone(db: Database): string | null {
	const row = db
		.prepare('SELECT timezone FROM scheduled_tasks WHERE retired_at IS NULL ORDER BY last_seen_at DESC LIMIT 1')
		.get() as { timezone: string } | null;
	return row?.timezone ?? null;
}

function clock(epochSeconds: number, tz: string | null): string {
	const format = (timeZone: string) =>
		new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
			new Date(epochSeconds * 1000),
		);
	if (tz) {
		try {
			return format(tz);
		} catch {
			// An unknown zone falls through to a labelled UTC rather than a wrong local time.
		}
	}
	return `${format('UTC')} UTC`;
}
