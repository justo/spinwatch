import type { Database } from 'bun:sqlite';

// ZFS maintenance observed as spans (#210).
//
// The probe reports maintenance as point samples ("a scrub was running on this
// pool at time T"). A timeline needs intervals, so this collapses the samples:
// a kind seen on consecutive ticks extends one span; a kind that stops being
// reported closes it.
//
// Spans are closed at `last_seen_at`, not at the tick that noticed the absence.
// The operation finished somewhere between those two points, and the last time
// we actually saw it running is the only defensible end — extending to "now"
// would inflate every span by up to one poll interval and, on a restart, by the
// whole downtime.

export type MaintenanceKind = 'scrub' | 'resilver' | 'rebuild' | 'trim' | 'initialize' | 'expand';

export type MaintenanceSpan = {
	id: number;
	pool: string;
	kind: string;
	started_at: number;
	ended_at: number | null;
};

// recordMaintenance reconciles one pool's currently-running kinds against the
// spans already open for it. Returns how many spans it opened and closed.
export function recordMaintenance(
	db: Database,
	pool: string,
	activeKinds: string[],
	now: number,
): { opened: number; closed: number } {
	const active = new Set(activeKinds);
	let opened = 0;
	let closed = 0;

	db.transaction(() => {
		const open = db
			.prepare('SELECT id, kind, last_seen_at FROM maintenance_spans WHERE pool = ? AND ended_at IS NULL')
			.all(pool) as {
			id: number;
			kind: string;
			last_seen_at: number;
		}[];
		const openByKind = new Map(open.map(r => [r.kind, r]));

		for (const kind of active) {
			const existing = openByKind.get(kind);
			if (existing) {
				db.prepare('UPDATE maintenance_spans SET last_seen_at = ? WHERE id = ?').run(now, existing.id);
			} else {
				db.prepare(
					'INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, NULL, ?)',
				).run(pool, kind, now, now);
				opened++;
			}
		}

		for (const row of open) {
			if (active.has(row.kind)) continue;
			db.prepare('UPDATE maintenance_spans SET ended_at = ? WHERE id = ?').run(row.last_seen_at, row.id);
			closed++;
		}
	})();

	return { opened, closed };
}

// closeDanglingMaintenance finalises spans left open by an unclean shutdown.
//
// Run at startup, before the first tick. Without it a scrub that was running
// when the process died stays open forever and paints across the entire outage
// — the same crash-safety problem io_sessions has (#84), and the same fix.
export function closeDanglingMaintenance(db: Database): number {
	return db.prepare('UPDATE maintenance_spans SET ended_at = last_seen_at WHERE ended_at IS NULL').run().changes;
}

// queryMaintenanceSpans returns spans overlapping [from, to], oldest first.
// An open span is treated as running to `to`, matching how the timeline draws
// a live io_session.
export function queryMaintenanceSpans(
	db: Database,
	opts: { pool?: string | null; from: number; to: number },
): MaintenanceSpan[] {
	let q = `SELECT id, pool, kind, started_at, ended_at
           FROM maintenance_spans
           WHERE started_at <= ? AND COALESCE(ended_at, ?) >= ?`;
	const params: (number | string)[] = [opts.to, opts.to, opts.from];
	if (opts.pool) {
		q += ' AND pool = ?';
		params.push(opts.pool);
	}
	q += ' ORDER BY started_at ASC';
	return db.prepare(q).all(...params) as MaintenanceSpan[];
}
