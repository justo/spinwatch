import { UNNAMED_READ } from '../../poller/attribution/transport';
import type { Database } from 'bun:sqlite';
import type { PossibleCause, TimelineWake } from '@spinwatch/shared';
import { wakeContext } from './wakeContext';
import type { IoSessionRow, SessionRow } from '../index';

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

// Recorded wakes in [from, to], oldest first, without their attributions.
export function queryWakes(db: Database, from: number, to: number): TimelineWake[] {
	const rows = db
		.prepare(`
    SELECT we.id, we.woken_at, NULLIF(we.pool, '') AS pool,
           (SELECT json_group_array(wed.disk_id) FROM wake_event_disks wed WHERE wed.wake_event_id = we.id) AS disk_ids
      FROM wake_events we
     WHERE we.woken_at >= ? AND we.woken_at <= ?
     ORDER BY we.woken_at, we.id
  `)
		.all(from, to) as (Omit<TimelineWake, 'disk_ids'> & { disk_ids: string })[];
	return rows.map(r => ({ ...r, disk_ids: JSON.parse(r.disk_ids) as number[] }));
}

// Match the captured identity, since different services can share a name.
// A pool read miss may have no dataset. When it does, require a match against
// the session's single dataset or one of its recorded members.
// Older sessions can lack all dataset evidence. Only match a logical write
// entirely inside one such session with enough recorded calls to account for
// it. Verified commit counts cannot be compared to logical call counts.
// `<> 'ebpf_io'` is the partial index predicate, which SQLite matches by text.
const matchesSession = (a: string, s: string) => `
      ${a}.identity_id = ${s}.identity_id
      AND ${a}.pool = ${s}.pool
      AND ${s}.capture_kind <> 'ebpf_io'
      AND (${a}.last_event_at >= ${s}.started_at OR (
        ${a}.source = 'disk_read' AND ${a}.dataset IS NULL
        AND ${a}.first_event_at = ${a}.last_event_at
        AND ${s}.started_at = ${a}.last_event_at + 1 AND ${s}.read_count > 0
      ))
      AND ${a}.first_event_at <= ${s}.ended_at
      AND ((${a}.source = 'disk_read' AND ${a}.dataset IS NULL)
        OR ${a}.dataset IS ${s}.dataset OR EXISTS (
        SELECT 1 FROM io_session_datasets d
        WHERE d.session_id = ${s}.id AND d.dataset = ${a}.dataset
      ) OR (
        ${a}.source = 'txg_candidate' AND ${s}.dataset IS NULL
        AND ${a}.first_event_at >= ${s}.started_at AND ${a}.last_event_at <= ${s}.ended_at
        AND ${a}.write_count > 0 AND ${s}.write_count >= ${a}.write_count
        AND NOT EXISTS (SELECT 1 FROM io_session_datasets d WHERE d.session_id = ${s}.id)
      ))`;

// A pool miss and the first logical read can fall on opposite sides of a
// second boundary. Prefer overlap, then a unique next-second read session.
// A write can itself need a block read. Only the next-second fallback
// requires a logical read. Keep the original call counts in both cases.
// UNVALIDATED(#649): adjacent calls from one identity could be separate
// operations. A controlled read can check whether they belong together.
export const sessionCarries = (a: string, s: string) => `
      ${a}.is_primary = 1
      AND ${a}.source IN ('disk_read', 'txg_candidate', 'txg_writer')
      AND ${matchesSession(a, s)}
      AND NOT EXISTS (
        SELECT 1 FROM io_sessions other WHERE other.id <> ${s}.id AND ${matchesSession(a, 'other')}
        AND (other.started_at <= ${a}.last_event_at OR ${s}.started_at > ${a}.last_event_at)
      )`;

// The maintenance twin; see MAINTENANCE_WOKE_SQL.
export const spanCarries = (a: string, m: string) => `
      ${a}.is_primary = 1
      AND ${a}.source = 'zfs'
      AND ${a}.pool = ${m}.pool
      AND ${a}.process_name = 'ZFS ' || ${m}.kind
      AND ${a}.last_event_at >= ${m}.started_at
      AND ${a}.first_event_at <= COALESCE(${m}.ended_at, unixepoch())`;

export const WOKE_DISK_SQL = `
  EXISTS (SELECT 1 FROM wake_attributions a WHERE ${sessionCarries('a', 's')}) AS woke_disk`;

// A shared flush still draws one wake. Keep the other writers in the selected
// bar's detail even when continuous recording is off and they have no sessions.
const WAKE_DETAIL_SQL = `
  CASE WHEN a.source IN ('txg_candidate', 'txg_writer') THEN
    a.detail || COALESCE((
      SELECT ' · Also wrote · ' || group_concat(t.process_name, ', ' ORDER BY t.id)
      FROM wake_attributions t
      WHERE t.wake_event_id = a.wake_event_id AND t.relation = 'tie'
        AND t.source IN ('txg_candidate', 'txg_writer')
    ), '')
  ELSE a.detail END`;

// Show identical explanations once, but count each wake's physical misses.
// Session read_count and write_count always measure logical calls.
const SESSION_WAKE_EVIDENCE_SQL = `
  (SELECT json_group_array(json_object('source', source, 'confidence', confidence,
                                      'detail', explanation, 'miss_count', misses, 'ids', json(wake_ids)))
     FROM (
       SELECT a.source, a.confidence, ${WAKE_DETAIL_SQL} AS explanation,
              json_group_array(a.wake_event_id ORDER BY a.id) AS wake_ids,
              SUM(CASE WHEN a.source = 'disk_read' THEN a.read_count ELSE 0 END) AS misses
         FROM wake_attributions a WHERE ${sessionCarries('a', 's')}
        GROUP BY a.source, a.confidence, explanation
        ORDER BY MIN(a.first_event_at), MIN(a.id)
     )) AS wake_evidence`;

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
                    i.container_image, i.compose_project, i.compose_service, ${SESSION_WAKE_EVIDENCE_SQL}
             FROM io_sessions s
             LEFT JOIN attribution_identities i ON i.id = s.identity_id
            WHERE s.started_at <= ? AND s.ended_at >= ? AND s.capture_kind <> 'ebpf_io'`;
	const params: (number | string)[] = [opts.to, opts.from];
	if (opts.pool) {
		q += ' AND s.pool = ?';
		params.push(opts.pool);
	}
	q += ' ORDER BY s.started_at ASC';
	const rows = db.prepare(q).all(...params) as (Omit<IoSessionRow, 'wake_evidence'> & { wake_evidence: string })[];
	return rows.map(row => {
		if (row.wake_evidence === '[]') return { ...row, woke_disk: 0, wake_evidence: [] };
		// Attribution IDs change on retry. Keep the wake IDs even when identical explanations collapse.
		type Evidence = NonNullable<IoSessionRow['wake_evidence']>[number];
		const groups = JSON.parse(row.wake_evidence) as (Evidence & { ids: number[] })[];
		const wake_event_ids: number[] = [];
		const wake_evidence = groups.map(({ ids, ...evidence }) => {
			wake_event_ids.push(...ids);
			return evidence;
		});
		return { ...row, woke_disk: 1, wake_event_ids, wake_evidence };
	});
}

// A primary wake attribution that no session or span already carries as its
// `woke_disk`, so the timeline draws it as a bar of its own.
export type WakeOnlyRow = {
	wake_event_ids: number[];
	possible_cause?: PossibleCause;
	id: number;
	source: string;
	process_name: string;
	raw_process_name: string | null;
	identity_id: number | null;
	container_id: string | null;
	container_name: string | null;
	pool: string;
	dataset: string | null;
	first_event_at: number;
	last_event_at: number;
	read_count: number;
	write_count: number;
	confidence: string;
	detail: string | null;
	known_cause: string | null;
	container_image: string | null;
	compose_project: string | null;
	compose_service: string | null;
};

// Excludes what WOKE_DISK_SQL and MAINTENANCE_WOKE_SQL carry, over the rows the
// client draws (strict edges, as layoutProcessBars), so each wake draws once.
export function queryWakeOnlyAttributions(
	db: Database,
	opts: { pool?: string | null; from: number; to: number },
): WakeOnlyRow[] {
	const inWindow = (a: string) =>
		`${a}.first_event_at <= $to AND ${a}.last_event_at >= $from${opts.pool ? ` AND ${a}.pool = $pool` : ''}`;
	const q = `SELECT a.wake_event_id, a.id, a.source, a.process_name, a.raw_process_name, a.identity_id,
                    a.container_id, a.container_name, a.pool, a.dataset,
                    a.first_event_at, a.last_event_at, a.read_count, a.write_count,
                    a.confidence, ${WAKE_DETAIL_SQL} AS detail,
                    i.known_cause, i.container_image, i.compose_project, i.compose_service
             FROM wake_attributions a
             LEFT JOIN attribution_identities i ON i.id = a.identity_id
            WHERE a.is_primary = 1
              AND ${inWindow('a')}
              AND a.id NOT IN (
                SELECT c.id FROM io_sessions s JOIN wake_attributions c ON ${sessionCarries('c', 's')}
                 WHERE s.started_at < $to AND s.ended_at > $from AND ${inWindow('c')})
              AND NOT EXISTS (
                SELECT 1 FROM maintenance_spans m
                 WHERE m.started_at < $to AND COALESCE(m.ended_at, $to) > $from AND ${spanCarries('a', 'm')})
            ORDER BY a.first_event_at ASC`;
	const params: Record<string, number | string> = { $from: opts.from, $to: opts.to };
	if (opts.pool) params.$pool = opts.pool;
	const rows = db.prepare(q).all(params) as (Omit<WakeOnlyRow, 'wake_event_ids'> & { wake_event_id: number })[];
	const unresolved = db
		.prepare(`SELECT id FROM wake_events WHERE attribution_status='unresolved'
		AND woken_at BETWEEN $from AND $to ${opts.pool ? 'AND pool=$pool' : ''}`)
		.all(params) as { id: number }[];
	const context = wakeContext(db, [
		...unresolved.map(w => w.id),
		...rows
			.filter(r => r.source === 'txg' || (r.source === 'zfs' && r.process_name === UNNAMED_READ))
			.map(r => r.wake_event_id),
	]);
	const result: WakeOnlyRow[] = rows.map(({ wake_event_id, ...row }) => {
		const match = context.get(wake_event_id);
		return { ...row, wake_event_ids: [wake_event_id], ...(match && { possible_cause: match.cause }) };
	});
	// With no primary there is no existing bar to carry the association.
	// Place it at the wake, not across the whole maintenance interval.
	for (const { id } of unresolved) {
		const match = context.get(id);
		if (!match) continue;
		const { observation: a, cause } = match;
		result.push({
			id: a.id,
			wake_event_ids: [id],
			source: a.source,
			process_name: a.process_name,
			raw_process_name: a.raw_process_name,
			pool: a.pool,
			dataset: a.dataset,
			first_event_at: a.woken_at,
			last_event_at: a.woken_at,
			read_count: 0,
			write_count: 0,
			confidence: cause.confidence,
			detail: null,
			possible_cause: cause,
			identity_id: null,
			container_id: null,
			container_name: null,
			container_image: null,
			compose_project: null,
			compose_service: null,
			known_cause: null,
		});
	}
	return result;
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
