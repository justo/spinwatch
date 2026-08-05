import type { Database } from 'bun:sqlite';

// Wake events with primary attribution (highest-confidence, earliest-event per
// wake) and the set of member drives that woke together for this pool wake
// (#23). The members are aggregated into a JSON array so each wake is one row.
const WAKE_SELECT = `
  SELECT we.id, we.woken_at, we.pool,
    (SELECT json_group_array(json_object(
        'disk_id', wed.disk_id,
        'device',  COALESCE(pm.device, ''),
        'label',   d.label))
     FROM wake_event_disks wed
     JOIN disks d ON d.id = wed.disk_id
     LEFT JOIN pool_memberships pm ON pm.disk_id = wed.disk_id AND pm.left_at IS NULL
     WHERE wed.wake_event_id = we.id) AS disks_json,
    wa.process_name AS waker_process,
    wa.pid          AS waker_pid,
    wa.container_id, wa.container_name,
    wa.source       AS attribution_source,
    wa.confidence   AS attribution_confidence,
    -- The identity behind the primary attribution, so the row opens the detail
    -- panel (#171). Null on wakes recorded before identities existed, and on
    -- non-file causes, which carry no captured /proc facts to normalise.
    wa.identity_id  AS identity_id
  FROM wake_events we
  LEFT JOIN wake_attributions wa ON wa.id = (
    SELECT id FROM wake_attributions
    WHERE wake_event_id=we.id
    ORDER BY is_primary DESC,
             CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
             first_event_at ASC
    LIMIT 1
  )`;

// Parse the aggregated member array into a real `disks` field on the response.
function mapEvent(r: Record<string, unknown>) {
	const { disks_json, ...rest } = r;
	return { ...rest, disks: disks_json ? JSON.parse(disks_json as string) : [] };
}

// Wake events, newest-first, optionally filtered to a disk and/or time window.
// `limit` is clamped to 500.
export function listWakeEvents(
	db: Database,
	opts: { disk_id?: string; from?: string; to?: string; limit?: string },
): unknown[] {
	let q = WAKE_SELECT + ' WHERE 1=1';
	const params: string[] = [];
	// Filter to wakes this disk was a member of (it may be one of several).
	if (opts.disk_id) {
		q += ' AND we.id IN (SELECT wake_event_id FROM wake_event_disks WHERE disk_id=?)';
		params.push(opts.disk_id);
	}
	if (opts.from) {
		q += ' AND we.woken_at>=?';
		params.push(opts.from);
	}
	if (opts.to) {
		q += ' AND we.woken_at<=?';
		params.push(opts.to);
	}
	q += ` ORDER BY we.woken_at DESC LIMIT ${Math.min(parseInt(opts.limit ?? '50'), 500)}`;
	return (db.prepare(q).all(...params) as Record<string, unknown>[]).map(mapEvent);
}

// A single wake event by id, or null.
export function getWakeEvent(db: Database, id: string | number): unknown | null {
	const event = db.prepare(WAKE_SELECT + ' WHERE we.id=?').get(id) as Record<string, unknown> | null;
	return event ? mapEvent(event) : null;
}

// All attribution rows for a wake, primary first then by confidence and activity.
export function listAttributions(db: Database, eventId: string | number): unknown[] {
	return db
		.prepare(`
    SELECT id, process_name, pid, container_id, container_name, pool, source,
           read_count, write_count, first_event_at, last_event_at, confidence,
           raw_process_name, enrichment_source, dataset, detail, score, is_primary,
           identity_id
    FROM wake_attributions
    WHERE wake_event_id = ?
    ORDER BY is_primary DESC,
             CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
             read_count + write_count DESC
  `)
		.all(eventId);
}
