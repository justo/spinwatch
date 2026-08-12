import type { Database } from 'bun:sqlite';

// Dashboard summary: drive state counts and wake totals over rolling windows,
// plus the single busiest waker (by distinct wake events) over the last 7 days.
export function getStats(db: Database): Record<string, unknown> {
	const stats = db
		.prepare(`
    SELECT
      (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
        WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='spinning')   AS drives_spinning,
      (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
        WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='low_power')  AS drives_low_power,
      (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
        WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='sleep')      AS drives_sleeping,
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','start of day'))  AS wakes_today,
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-7 days'))       AS wakes_7d,
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-30 days'))      AS wakes_30d
  `)
		.get() as Record<string, number>;

	// Count distinct wake events per container, not attribution rows.
	const topWaker = db
		.prepare(`
    SELECT wa.container_name, COUNT(DISTINCT wa.wake_event_id) AS wake_count
    FROM wake_attributions wa
    JOIN wake_events we ON we.id=wa.wake_event_id
    WHERE we.woken_at>=unixepoch('now','-7 days') AND wa.container_name IS NOT NULL
    GROUP BY wa.container_name ORDER BY wake_count DESC LIMIT 1
  `)
		.get() as { container_name: string; wake_count: number } | null;
	return { ...stats, top_waker_7d: topWaker };
}

// Named ranges for the wake-causes card, in seconds.
const CAUSE_RANGES: Record<string, number> = {
	'24h': 86400,
	'1w': 604800,
	'1mo': 2592000,
	'3mo': 7776000,
};

// Top wake causes over a range: the primary attribution per wake, grouped by
// (process, source). `wakes` counts wakes caused; `peak` is the busiest single
// hour for that cause.
//
// Each row also carries an identity, so a cause opens the detail panel (#171).
// The grouping key is a *name*, though, and a name is not an identity: two
// containers can both run `rclone` with entirely different command lines and
// land in one row here. So the row reports both the dominant identity (most
// wakes in the group) and how many distinct ones there are, and the panel says
// so when the count is above one rather than presenting one command line as if
// it were the whole story.
export function getCauses(db: Database, range: string): unknown[] {
	const seconds = CAUSE_RANGES[range] ?? CAUSE_RANGES['24h']!;
	const since = Math.floor(Date.now() / 1000) - seconds;
	return db
		.prepare(`
    WITH primary_wakes AS (
      SELECT wa.process_name AS process, wa.source AS source, we.woken_at AS woken_at,
             wa.identity_id AS identity_id
      FROM wake_attributions wa
      JOIN wake_events we ON we.id = wa.wake_event_id
      WHERE wa.is_primary = 1 AND we.woken_at >= ?
    ),
    hourly AS (
      SELECT process, source, woken_at / 3600 AS hr, COUNT(*) AS cnt
      FROM primary_wakes GROUP BY process, source, hr
    )
    SELECT p.process, p.source, COUNT(*) AS wakes,
           (SELECT MAX(cnt) FROM hourly h WHERE h.process = p.process AND h.source = p.source) AS peak,
           (SELECT COUNT(DISTINCT q.identity_id) FROM primary_wakes q
             WHERE q.process = p.process AND q.source = p.source AND q.identity_id IS NOT NULL) AS identity_count,
           (SELECT q.identity_id FROM primary_wakes q
             WHERE q.process = p.process AND q.source = p.source AND q.identity_id IS NOT NULL
             GROUP BY q.identity_id ORDER BY COUNT(*) DESC, q.identity_id ASC LIMIT 1) AS identity_id
    FROM primary_wakes p
    GROUP BY p.process, p.source
    ORDER BY wakes DESC
    LIMIT 12
  `)
		.all(since);
}
