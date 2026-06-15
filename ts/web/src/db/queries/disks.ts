import type { Database } from 'bun:sqlite'

// Active disks: those with an open pool membership (left_at IS NULL), each
// annotated with its current state and recent wake counts.
export function listActiveDisks(db: Database): unknown[] {
  return db.prepare(`
    SELECT d.id, pm.device, d.label, pm.pool, d.model, d.serial, d.spec_id,
      (SELECT raw_state   FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_raw_state,
      (SELECT tier        FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_tier,
      (SELECT recorded_at FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS last_state_change,
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','start of day')) AS wake_count_today,
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d
    FROM disks d
    JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
  `).all()
}

// A single disk with its current device path and pool (NULL if not active).
export function getDiskById(db: Database, id: string | number): unknown | null {
  return db.prepare(`
    SELECT d.id, pm.device, d.label, pm.pool, d.model, d.serial, d.spec_id, d.created_at
    FROM disks d
    LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    WHERE d.id=?
  `).get(id) ?? null
}

// The device path for a disk's active pool membership, or null if it has none.
export function getActiveDevice(db: Database, diskId: string | number): string | null {
  const pm = db.prepare(
    'SELECT device FROM pool_memberships WHERE disk_id=? AND left_at IS NULL'
  ).get(diskId) as { device: string } | null
  return pm ? pm.device : null
}

// All known disks with their current device path and pool. Backs /config/devices.
export function listDevices(db: Database): unknown[] {
  return db.prepare(`
    SELECT d.id, pm.device, d.label, pm.pool
    FROM disks d
    LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
  `).all()
}
