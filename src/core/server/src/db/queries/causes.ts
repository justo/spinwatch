import type { Database } from 'bun:sqlite';

// Detail for a cause with no process behind it: ZFS maintenance, a txg flush, a
// journal daemon. Keyed by `(source, name)` as `wake_attributions` recorded it;
// for ZFS the label carries the kind (`'ZFS ' || kind`, the relation
// MAINTENANCE_WOKE_SQL already joins on), so its spans are reachable too.

export type CauseSource = 'zfs' | 'txg' | 'journal';

// One appearance of the cause. A maintenance span is a real interval the probe
// watched; every other source is the window of a wake it was attributed to, so
// `endedAt` is the last event seen rather than an ending.
export type CauseInstance = {
	id: number;
	pool: string | null;
	startedAt: number;
	endedAt: number | null;
	wokeDisk: boolean;
	confidence: string | null;
	detail: string | null;
};

export type CauseActivity = {
	instances: number;
	wakes: number;
	pools: string[];
	firstActivityAt: number | null;
	lastActivityAt: number | null;
};

export type CauseDetail = {
	source: CauseSource;
	name: string;
	/** 'maintenance' when the instances are watched spans, 'attribution' when they are wake windows. */
	kind: 'maintenance' | 'attribution';
	/** The ZFS operation behind the label, for a maintenance cause; null otherwise. */
	operation: string | null;
	activity: CauseActivity;
	instances: CauseInstance[];
};

const MAINTENANCE_PREFIX = 'ZFS ';

export function maintenanceKindOf(source: string, name: string): string | null {
	if (source !== 'zfs' || !name.startsWith(MAINTENANCE_PREFIX)) return null;
	const kind = name.slice(MAINTENANCE_PREFIX.length);
	return kind === '' ? null : kind;
}

// Wakes and bounds come from the attributions either way: a span records that
// something ran, not that it woke a disk, and the count that matters here is
// "how often was this the reason a disk spun up".
function attributionActivity(db: Database, source: string, name: string): Omit<CauseActivity, 'instances'> {
	const row = db
		.prepare(
			`SELECT COUNT(DISTINCT CASE WHEN is_primary = 1 THEN wake_event_id END) AS wakes,
              MIN(first_event_at) AS first_at,
              MAX(last_event_at)  AS last_at
         FROM wake_attributions
        WHERE source = ? AND process_name = ? AND identity_id IS NULL`,
		)
		.get(source, name) as Record<string, number | null>;

	const pools = (
		db
			.prepare(
				`SELECT DISTINCT pool FROM wake_attributions
          WHERE source = ? AND process_name = ? AND pool IS NOT NULL AND pool <> ''
          ORDER BY pool`,
			)
			.all(source, name) as { pool: string }[]
	).map(r => r.pool);

	return {
		wakes: Number(row.wakes ?? 0),
		pools,
		firstActivityAt: row.first_at ?? null,
		lastActivityAt: row.last_at ?? null,
	};
}

function maintenanceInstances(db: Database, kind: string, limit: number): CauseInstance[] {
	const rows = db
		.prepare(
			`SELECT m.id, m.pool, m.started_at, m.ended_at,
              EXISTS (
                SELECT 1 FROM wake_attributions a
                 WHERE a.is_primary = 1 AND a.source = 'zfs' AND a.pool = m.pool
                   AND a.process_name = 'ZFS ' || m.kind
                   AND a.last_event_at >= m.started_at
                   AND a.first_event_at <= COALESCE(m.ended_at, unixepoch())
              ) AS woke_disk
         FROM maintenance_spans m
        WHERE m.kind = ?
        ORDER BY m.started_at DESC
        LIMIT ?`,
		)
		.all(kind, limit) as Record<string, number | string | null>[];

	return rows.map(r => ({
		id: Number(r.id),
		pool: (r.pool as string | null) || null,
		startedAt: Number(r.started_at),
		endedAt: r.ended_at === null ? null : Number(r.ended_at),
		wokeDisk: r.woke_disk === 1,
		confidence: null,
		detail: null,
	}));
}

function attributionInstances(db: Database, source: string, name: string, limit: number): CauseInstance[] {
	const rows = db
		.prepare(
			`SELECT id, pool, first_event_at, last_event_at, is_primary, confidence, detail
         FROM wake_attributions
        WHERE source = ? AND process_name = ? AND identity_id IS NULL
        ORDER BY first_event_at DESC
        LIMIT ?`,
		)
		.all(source, name, limit) as Record<string, number | string | null>[];

	return rows.map(r => ({
		id: Number(r.id),
		pool: (r.pool as string | null) || null,
		startedAt: Number(r.first_event_at),
		endedAt: Number(r.last_event_at),
		wokeDisk: r.is_primary === 1,
		confidence: (r.confidence as string | null) ?? null,
		detail: (r.detail as string | null) ?? null,
	}));
}

// Null when nothing has ever been recorded under this name: a page for a cause
// the install has never seen would be a page of zeroes claiming to be a fact.
export function getCauseDetail(db: Database, source: CauseSource, name: string, limit: number): CauseDetail | null {
	const attributionCount = Number(
		(
			db
				.prepare(
					`SELECT COUNT(*) AS n FROM wake_attributions
            WHERE source = ? AND process_name = ? AND identity_id IS NULL`,
				)
				.get(source, name) as { n: number }
		).n ?? 0,
	);

	// A ZFS label only means "maintenance" when the probe actually watched spans
	// for it: an install whose probe predates span capture still has the wakes,
	// and reporting nought runs over a page of them would read as a bug.
	const spanCount = maintenanceKindOf(source, name)
		? Number(
				(
					db
						.prepare('SELECT COUNT(*) AS n FROM maintenance_spans WHERE kind = ?')
						.get(maintenanceKindOf(source, name)) as {
						n: number;
					}
				).n ?? 0,
			)
		: 0;
	const kind = spanCount > 0 ? maintenanceKindOf(source, name) : null;

	const activity = attributionActivity(db, source, name);
	const instances = kind ? maintenanceInstances(db, kind, limit) : attributionInstances(db, source, name, limit);

	if (spanCount === 0 && attributionCount === 0) return null;

	// A span the probe watched is the better bound when there is one: a scrub that
	// woke nothing still ran, and the attributions know nothing about it.
	const spanBounds = kind
		? (db
				.prepare(
					'SELECT MIN(started_at) AS first_at, MAX(COALESCE(ended_at, last_seen_at)) AS last_at FROM maintenance_spans WHERE kind = ?',
				)
				.get(kind) as Record<string, number | null>)
		: { first_at: null, last_at: null };

	const outer = (a: number | null, b: number | null, pick: (x: number, y: number) => number): number | null =>
		a === null ? b : b === null ? a : pick(a, b);

	const spanPools = kind
		? (
				db.prepare('SELECT DISTINCT pool FROM maintenance_spans WHERE kind = ? ORDER BY pool').all(kind) as {
					pool: string;
				}[]
			).map(r => r.pool)
		: [];

	return {
		source,
		name,
		kind: kind ? 'maintenance' : 'attribution',
		operation: kind,
		activity: {
			...activity,
			instances: kind ? spanCount : attributionCount,
			pools: [...new Set([...activity.pools, ...spanPools])].sort(),
			firstActivityAt: outer(activity.firstActivityAt, spanBounds.first_at ?? null, Math.min),
			lastActivityAt: outer(activity.lastActivityAt, spanBounds.last_at ?? null, Math.max),
		},
		instances,
	};
}
