import type { Database } from 'bun:sqlite';
import type { SessionRow, IoSessionRow } from '../index';

// getSessions returns daemon coverage sessions whose interval overlaps
// [from, to], each annotated with effective_end (ended_at ?? last_seen_at).
export function getSessions(db: Database, from: number, to: number): SessionRow[] {
	return db
		.prepare(`
    SELECT id, started_at, last_seen_at, ended_at,
           COALESCE(ended_at, last_seen_at) AS effective_end
    FROM daemon_sessions
    WHERE started_at <= ? AND COALESCE(ended_at, last_seen_at) >= ?
    ORDER BY started_at ASC
  `)
		.all(to, from) as SessionRow[];
}

// woke_disk: did this session spin the pool up? The two capture paths are
// independent — the poll loop records a wake and its attributions when it sees a
// STANDBY→ACTIVE transition, while the sampler sessionizes the probe's event
// stream with no idea what the drives are doing — so nothing links them at write
// time. They do observe the same events, though, through the same
// normalize→enrich→group core, which makes the join exact rather than a guess:
// an attribution's [first_event_at, last_event_at] is the very run of IO the
// sampler folded into a session, so the two spans overlap for the session that
// caused the wake and for no other.
//
// Only the primary attribution counts. A wake window catches every process that
// happened to be writing; `is_primary` is the one selectPrimary judged the cause,
// and is what the events view reports as the waker — so orange means the same
// thing in both places.
export const WOKE_DISK_SQL = `
  EXISTS (
    SELECT 1
    FROM wake_attributions a
    JOIN wake_events w ON w.id = a.wake_event_id
    WHERE a.is_primary = 1
      AND a.process_name = s.process_name
      AND a.pool = s.pool
      AND COALESCE(a.container_id, '') = s.container_id
      AND a.last_event_at >= s.started_at
      AND a.first_event_at <= s.ended_at
  ) AS woke_disk`;

// queryIoSessions returns IO activity sessions whose [started_at, ended_at]
// interval overlaps [from, to], optionally restricted to one pool, oldest-first.
// Each row carries `woke_disk` (see above) so the timeline can paint the session
// that spun the pool up without re-deriving the attribution client-side.
export function queryIoSessions(
	db: Database,
	opts: { pool?: string | null; from: number; to: number },
): IoSessionRow[] {
	// The identity join carries the captured comm and the recognised program
	// through to the UI (#78). `process_name` is the enriched display name, so
	// without `raw_process` a session labelled `middlewared` gives the user no way
	// back to the `asyncio_loop` they actually saw in `ps`. LEFT so sessions that
	// predate identities still return, with both columns null.
	let q = `SELECT s.*, i.raw_process, i.known_cause,
                    i.container_image, i.compose_project, i.compose_service, ${WOKE_DISK_SQL}
             FROM io_sessions s
             LEFT JOIN attribution_identities i ON i.id = s.identity_id
            WHERE s.started_at <= ? AND s.ended_at >= ?`;
	const params: (number | string)[] = [opts.to, opts.from];
	if (opts.pool) {
		q += ' AND s.pool = ?';
		params.push(opts.pool);
	}
	q += ' ORDER BY s.started_at ASC';
	return db.prepare(q).all(...params) as IoSessionRow[];
}

// Pool membership intervals overlapping [from, to]. The timeline uses these to
// attribute each disk's state segments to the pool it was actually in at that
// time, so history doesn't retroactively move when a disk changes pools. #61
export function queryMemberships(db: Database, from: number, to: number): unknown[] {
	return db
		.prepare(`
    SELECT id, disk_id, pool, device, joined_at, left_at
    FROM pool_memberships
    WHERE joined_at <= ? AND (left_at IS NULL OR left_at >= ?)
    ORDER BY disk_id ASC, joined_at ASC
  `)
		.all(to, from);
}
