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
	/** 1 when this run is the primary cause of a wake it overlaps (see below). */
	woke_disk: number;
};

// recordMaintenance reconciles one pool's running kinds against the spans
// already open for it. Returns how many spans it opened and closed.
//
// `seen` maps each kind still running to the timestamp of the newest sample
// that observed it — the probe's own clock, not the caller's. That distinction
// is the whole point of closing at `last_seen_at`: /zfs/activity answers with
// every sample in a window around the request, so a kind can still be reported
// for up to a window after it actually stopped. Stamping "now" here would put
// that lag straight back into the span end this module exists to keep honest.
export function recordMaintenance(
	db: Database,
	pool: string,
	seen: Map<string, number>,
): { opened: number; closed: number } {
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

		for (const [kind, at] of seen) {
			const existing = openByKind.get(kind);
			if (existing) {
				// MAX, not assignment: samples arrive newest-first within a window
				// that slides, so a late or re-served older sample must never walk a
				// span's last sighting backwards.
				db.prepare('UPDATE maintenance_spans SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(
					at,
					existing.id,
				);
			} else {
				db.prepare(
					'INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES (?, ?, ?, NULL, ?)',
				).run(pool, kind, at, at);
				opened++;
			}
		}

		for (const row of open) {
			if (seen.has(row.kind)) continue;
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

// Whether this run is what spun the pool up — the maintenance twin of
// io_sessions' WOKE_DISK_SQL, and the reason both kinds of bar can share one
// lane: "woke disk" has to mean the same thing whichever produced it.
//
// `causes/zfs.ts` already writes these rows, so the match is a pool + time
// overlap plus the kind. Matching the kind matters: a pool that was woken by a
// scrub must not light up the trim bar sitting beside it.
//
// The name join is a prefix rather than a foreign key because attributions
// predate spans and store only a label. `zfsAttributionLabel` owns that format;
// a test pins the two together so the coupling cannot drift silently.
//
// Only `is_primary` counts, exactly as for a process bar — a wake window catches
// everything that was busy, and orange has to mean "this is the cause" in both
// places or the shared lane is lying.
const MAINTENANCE_WOKE_SQL = `
  EXISTS (
    SELECT 1
    FROM wake_attributions a
    WHERE a.is_primary = 1
      AND a.source = 'zfs'
      AND a.pool = m.pool
      AND a.process_name = 'ZFS ' || m.kind
      AND a.last_event_at >= m.started_at
      AND a.first_event_at <= COALESCE(m.ended_at, unixepoch())
  ) AS woke_disk`;

// queryMaintenanceSpans returns spans overlapping [from, to], oldest first.
// An open span is treated as running to `to`, matching how the timeline draws
// a live io_session.
export function queryMaintenanceSpans(
	db: Database,
	opts: { pool?: string | null; from: number; to: number },
): MaintenanceSpan[] {
	let q = `SELECT m.id, m.pool, m.kind, m.started_at, m.ended_at, ${MAINTENANCE_WOKE_SQL}
           FROM maintenance_spans m
           WHERE m.started_at <= ? AND COALESCE(m.ended_at, ?) >= ?`;
	const params: (number | string)[] = [opts.to, opts.to, opts.from];
	if (opts.pool) {
		q += ' AND m.pool = ?';
		params.push(opts.pool);
	}
	q += ' ORDER BY m.started_at ASC';
	return db.prepare(q).all(...params) as MaintenanceSpan[];
}
