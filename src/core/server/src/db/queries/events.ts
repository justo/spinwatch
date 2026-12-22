import { UNNAMED_READ } from '../../poller/attribution/transport';
import type { Database } from 'bun:sqlite';
import { wakeContext } from './wakeContext';

// Wake events with primary attribution (highest-confidence, earliest-event per
// wake) and the set of member drives that woke together for this pool wake
// (#23). The members are aggregated into a JSON array so each wake is one row.
const WAKE_SELECT = `
  SELECT we.id, we.woken_at, we.pool, we.attribution_status,
    (SELECT json_group_array(json_object(
        'disk_id', wed.disk_id,
        'device',  CASE WHEN pm.joined_at <= we.woken_at THEN pm.device
                        ELSE COALESCE((
                          SELECT m.device FROM pool_memberships m
                          WHERE m.disk_id = wed.disk_id AND m.joined_at <= we.woken_at
                            AND (m.left_at IS NULL OR m.left_at > we.woken_at)
                          ORDER BY m.joined_at DESC, m.id DESC LIMIT 1
                        ), pm.device, '') END,
        'label',   d.label))
     FROM wake_event_disks wed
     JOIN disks d ON d.id = wed.disk_id
     LEFT JOIN pool_memberships pm ON pm.disk_id = wed.disk_id AND pm.left_at IS NULL
     WHERE wed.wake_event_id = we.id) AS disks_json,
    wa.process_name AS waker_process,
    wa.pid          AS waker_pid,
    -- What the scheduled-task match reads (#236).
    wa.raw_process_name AS waker_raw_process,
    wa.dataset          AS waker_dataset,
    wa.first_event_at   AS waker_first_event_at,
    wa.container_id, wa.container_name,
    -- Container context (#172), joined from the identity: a container name of
    -- ix-immich-pgvecto-1 says far less than "pgvecto, part of immich".
    wi.container_image, wi.compose_project, wi.compose_service,
    wa.source       AS attribution_source,
    wa.confidence   AS attribution_confidence,
    -- The identity behind the primary attribution, so the row opens the detail
    -- panel (#171). Null on wakes recorded before identities existed, and on
    -- non-file causes, which carry no captured /proc facts to normalise.
    wa.identity_id  AS identity_id,
    -- Other writers in first-write order, or simultaneous causes (#299).
    -- IDs preserve the poller's millisecond ordering after storage in seconds.
    (SELECT json_group_array(json_object(
        'process_name', t.process_name,
        'source',       t.source,
        'identity_id',  t.identity_id) ORDER BY t.id)
     FROM wake_attributions t
     WHERE t.wake_event_id = we.id AND t.relation = 'tie') AS ties_json
  FROM wake_events we
  LEFT JOIN wake_attributions wa ON wa.id = (
    SELECT id FROM wake_attributions
    WHERE wake_event_id=we.id AND (we.attribution_status IS NULL OR is_primary = 1)
    ORDER BY is_primary DESC,
             CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
             first_event_at ASC
    LIMIT 1
  )
  LEFT JOIN attribution_identities wi ON wi.id = wa.identity_id`;

// Parse the aggregated member array into a real `disks` field on the response.
function mapEvent(r: Record<string, unknown>): Record<string, unknown> {
	const { disks_json, ties_json, ...rest } = r;
	return {
		...rest,
		disks: disks_json ? JSON.parse(disks_json as string) : [],
		waker_ties: ties_json ? JSON.parse(ties_json as string) : [],
	};
}

function withContext(db: Database, rows: ReturnType<typeof mapEvent>[]) {
	const ids = rows
		.filter(
			row =>
				row.attribution_status === 'unresolved' ||
				row.attribution_source === 'txg' ||
				(row.attribution_source === 'zfs' && row.waker_process === UNNAMED_READ),
		)
		.map(row => Number(row.id));
	const context = wakeContext(db, ids);
	return rows.map(row => {
		const match = context.get(Number(row.id));
		return match ? { ...row, possible_cause: match.cause } : row;
	});
}

export type WakeEventFilter = {
	disk_id?: string;
	pool?: string;
	from?: string;
	to?: string;
	limit?: string;
	before?: string;
};

// `<woken_at>:<id>` of a page's last row. The id breaks ties between wakes in
// the same second, which a bare timestamp would skip or repeat across pages.
export function parseEventCursor(raw: string): { wokenAt: number; id: number } | null {
	const m = /^(\d+):(\d+)$/.exec(raw);
	if (!m) return null;
	const wokenAt = Number(m[1]);
	const id = Number(m[2]);
	// Past 2^53 the digits no longer survive the number, so the cursor would mean something else.
	return Number.isSafeInteger(wokenAt) && Number.isSafeInteger(id) ? { wokenAt, id } : null;
}

// Wake events, newest-first, optionally filtered to a disk, pool and/or time
// window. `limit` is clamped to 1–500; junk reads as the default 50. `next` is
// the cursor for the following page, null once this one reached the end.
// Throws RangeError on a `before` that is not a cursor.
export function listWakeEventsPage(db: Database, opts: WakeEventFilter): { events: unknown[]; next: string | null } {
	let q = WAKE_SELECT + ' WHERE 1=1';
	const params: (string | number)[] = [];
	// Filter to wakes this disk was a member of (it may be one of several).
	if (opts.disk_id) {
		q += ' AND we.id IN (SELECT wake_event_id FROM wake_event_disks WHERE disk_id=?)';
		params.push(opts.disk_id);
	}
	if (opts.pool) {
		q += ' AND we.pool=?';
		params.push(opts.pool);
	}
	if (opts.from) {
		q += ' AND we.woken_at>=?';
		params.push(opts.from);
	}
	if (opts.to) {
		q += ' AND we.woken_at<=?';
		params.push(opts.to);
	}
	if (opts.before !== undefined) {
		const cursor = parseEventCursor(opts.before);
		if (!cursor) throw new RangeError('before must be a cursor from a previous page');
		q += ' AND (we.woken_at, we.id) < (?, ?)';
		params.push(cursor.wokenAt, cursor.id);
	}
	// SQLite reads a negative LIMIT as none.
	const asked = parseInt(opts.limit ?? '50', 10);
	const limit = Number.isFinite(asked) ? Math.max(1, Math.min(asked, 500)) : 50;
	// One row past the page says whether another follows, without a count query.
	q += ` ORDER BY we.woken_at DESC, we.id DESC LIMIT ${limit + 1}`;
	const rows = (db.prepare(q).all(...params) as Record<string, unknown>[]).map(mapEvent);
	const more = rows.length > limit;
	const events = more ? rows.slice(0, limit) : rows;
	const last = events[events.length - 1] as { woken_at: number; id: number } | undefined;
	return { events: withContext(db, events), next: more && last ? `${last.woken_at}:${last.id}` : null };
}

export function listWakeEvents(db: Database, opts: WakeEventFilter): unknown[] {
	return listWakeEventsPage(db, opts).events;
}

// A single wake event by id, or null.
export function getWakeEvent(db: Database, id: string | number): unknown | null {
	const event = db.prepare(WAKE_SELECT + ' WHERE we.id=?').get(id) as Record<string, unknown> | null;
	return event ? withContext(db, [mapEvent(event)])[0] : null;
}

// All attribution rows for a wake: the primary, its ties, its flush, then by
// confidence and activity.
export function listAttributions(db: Database, eventId: string | number): unknown[] {
	return db
		.prepare(`
    SELECT wa.id, wa.process_name, wa.pid, wa.container_id, wa.container_name,
           wa.pool, wa.source, wa.read_count, wa.write_count,
           wa.first_event_at, wa.last_event_at, wa.confidence,
           wa.raw_process_name, wa.enrichment_source, wa.dataset, wa.detail,
           wa.score, wa.is_primary, wa.relation, wa.identity_id,
           i.container_image, i.compose_project, i.compose_service
    FROM wake_attributions wa
    LEFT JOIN attribution_identities i ON i.id = wa.identity_id
    WHERE wa.wake_event_id = ?
    ORDER BY wa.is_primary DESC,
             CASE wa.relation WHEN 'tie' THEN 0 WHEN 'flush' THEN 1 ELSE 2 END,
             CASE WHEN wa.relation = 'tie' THEN wa.id END,
             CASE wa.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
             wa.read_count + wa.write_count DESC
  `)
		.all(eventId);
}
