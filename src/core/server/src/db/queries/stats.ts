import type { Database } from 'bun:sqlite';

// Dashboard summary: drive state counts and wake totals over rolling windows,
// plus the single busiest waker (by distinct wake events) over the last 7 days.
// Disabled pools are left out, as the Drives page leaves out their drives (#290).
const MONITORED = 'pool NOT IN (SELECT pool FROM disabled_pools)';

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
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-1 day') AND ${MONITORED}) AS wakes_24h,
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-7 days') AND ${MONITORED}) AS wakes_7d,
      (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-30 days') AND ${MONITORED}) AS wakes_30d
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

// Top wake causes over `from`..`to` (epoch seconds, inclusive), monitored pools
// only: the primary attribution per wake, grouped by (process, source), with each
// cause's latest wake. The totals count every wake in the window, so a share is of
// all attributed wakes, not of the 12 rows shown.
//
// Each row also carries an identity, so a cause opens the detail panel (#171).
// The grouping key is a *name*, and a name is not an identity: two containers can
// both run `rclone` with different command lines and land in one row. So the row
// reports the dominant identity (most wakes in the group) and how many distinct
// ones there are, and the panel says so when there is more than one. `group_name`
// is that identity's listed name (#573), which an old row's process_name may predate.
export function getCauses(db: Database, from: number, to: number) {
	const totals = db
		.prepare(`
    SELECT COUNT(*) AS total_wakes,
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM wake_attributions wa WHERE wa.wake_event_id = we.id AND wa.is_primary = 1
           )) AS attributed_wakes
    FROM wake_events we
    WHERE we.woken_at >= ? AND we.woken_at <= ? AND we.${MONITORED}
  `)
		.get(from, to) as { total_wakes: number; attributed_wakes: number };

	// Bound the per-cause metadata lookups to this window's indexed read.
	const rows = db
		.prepare(`
    WITH primary_wakes AS MATERIALIZED (
      SELECT wa.process_name AS process, wa.source, we.woken_at, we.pool,
             we.id AS wake_id, wa.identity_id
      FROM wake_events we
      JOIN wake_attributions wa ON wa.wake_event_id = we.id
      WHERE wa.is_primary = 1 AND we.woken_at >= ? AND we.woken_at <= ? AND we.${MONITORED}
    ),
    ranked AS (
      SELECT p.process, p.source, COUNT(*) AS wakes, MAX(p.woken_at) AS last_wake_at,
             COUNT(DISTINCT p.identity_id) AS identity_count
      FROM primary_wakes p
      GROUP BY p.process, p.source
      ORDER BY wakes DESC, last_wake_at DESC, p.process, p.source
      LIMIT 12
    )
    SELECT r.*, i.id AS identity_id, COALESCE(NULLIF(i.process, ''), i.raw_process) AS group_name,
           (SELECT q.pool FROM primary_wakes q
             WHERE q.process = r.process AND q.source = r.source AND q.woken_at = r.last_wake_at
             ORDER BY q.wake_id DESC LIMIT 1) AS last_wake_pool
    FROM ranked r LEFT JOIN attribution_identities i ON i.id = (
      SELECT q.identity_id FROM primary_wakes q
      WHERE q.process = r.process AND q.source = r.source AND q.identity_id IS NOT NULL
      GROUP BY q.identity_id ORDER BY COUNT(*) DESC, q.identity_id ASC LIMIT 1
    )
    ORDER BY r.wakes DESC, r.last_wake_at DESC, r.process, r.source
  `)
		.all(from, to);

	return { rows, ...totals };
}
