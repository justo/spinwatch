import type { Database } from 'bun:sqlite';
import { isPresent } from '../../presence';
import { describeDrive } from '@spinwatch/hdddb';
import { normalizeRawPowerState } from '@spinwatch/shared';
import { type PoolLeaf, memberLeaves } from './pools';

// Active disks: those with an open pool membership (left_at IS NULL) in a pool
// that is not switched off (#143), each annotated with its current state and
// recent wake counts.
//
// `pool` is NULLIF'd because the column is `NOT NULL DEFAULT ''` where '' means
// "pool unknown" (registerDisk writes `d.pool ?? ''`). The browser API declares
// `pool: string | null`, and every consumer of it reasonably reaches for `??` —
// which does not catch an empty string. Normalising here is what makes those
// reads correct rather than silently rendering a blank pool name.
export function listActiveDisks(db: Database, presenceCutoff: number | null): unknown[] {
	const rows = db
		.prepare(`
    SELECT d.id, pm.device, d.label, NULLIF(pm.pool, '') AS pool, d.model, d.serial, d.spec_id, d.last_seen_at,
      NULLIF(d.vdev_state, '') AS vdev_state, NULLIF(d.vdev_note, '') AS vdev_note,
      d.vdev_read, d.vdev_write, d.vdev_cksum,
      (SELECT raw_state   FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_raw_state,
      (SELECT tier        FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_tier,
      (SELECT recorded_at FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS last_state_change,
      d.hdd_standby, d.adv_power_mgmt,
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','-1 day'))       AS wake_count_24h,
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d
    FROM disks d
    JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    WHERE pm.pool NOT IN (SELECT pool FROM disabled_pools)
  `)
		.all() as { last_seen_at: number | null; model: string | null; device: string; pool: string | null }[];
	const leaves = memberLeaves(db);
	// `present` is derived, not stored: a membership stays open after a drive is
	// pulled (#60), so it cannot answer whether the probe still sees the disk.
	return rows.map(r => ({
		...r,
		...vdevRole(leaves, r.pool, r.device),
		present: isPresent(r.last_seen_at, presenceCutoff),
		profile: describeDrive(r.model),
	}));
}

const OBSERVED_WINDOW_S = 30 * 86_400;

// The power levels a drive was in during the last 30 days, including the one it
// was already in when they began. Failed and unsupported reads name no level.
export function observedStates(db: Database, diskId: number, now: number): string[] {
	const from = now - OBSERVED_WINDOW_S;
	const rows = db
		.prepare(`
    SELECT DISTINCT raw_state FROM disk_states
    WHERE disk_id = ?1 AND tier IN ('spinning', 'low_power', 'sleep') AND recorded_at >= COALESCE(
      (SELECT recorded_at FROM disk_states WHERE disk_id = ?1 AND recorded_at <= ?2
       AND NOT EXISTS (SELECT 1 FROM disks WHERE id = ?1 AND last_seen_at < ?2)
       ORDER BY recorded_at DESC LIMIT 1), ?2)
  `)
		.all(diskId, from) as { raw_state: string }[];
	return [...new Set(rows.map(r => normalizeRawPowerState(r.raw_state)))];
}

// The drive's role and vdev in its pool (#310), read from the last `/pools`
// snapshot. vdev_group is '' for a single-disk vdev and null when unknown.
function vdevRole(
	leaves: Map<string, PoolLeaf>,
	pool: string | null,
	device: string | null,
): { vdev_class: string | null; vdev_group: string | null } {
	const leaf = pool && device ? leaves.get(`${pool}\0${device}`) : undefined;
	return { vdev_class: leaf?.class ?? null, vdev_group: leaf?.group ?? null };
}

// A single disk with its current device path and pool (NULL if not active).
export function getDiskById(db: Database, id: string | number, presenceCutoff: number | null): unknown | null {
	const row = db
		.prepare(`
    SELECT d.id, pm.device, d.label, NULLIF(pm.pool, '') AS pool, d.model, d.serial, d.spec_id, d.created_at,
      d.last_seen_at,
      NULLIF(d.vdev_state, '') AS vdev_state, NULLIF(d.vdev_note, '') AS vdev_note,
      d.vdev_read, d.vdev_write, d.vdev_cksum
    FROM disks d
    LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    WHERE d.id=?
  `)
		.get(id) as {
		last_seen_at: number | null;
		model: string | null;
		device: string | null;
		pool: string | null;
	} | null;
	return row
		? {
				...row,
				...vdevRole(memberLeaves(db), row.pool, row.device),
				present: isPresent(row.last_seen_at, presenceCutoff),
				profile: describeDrive(row.model),
			}
		: null;
}

// The device path for a disk's active pool membership, or null if it has none.
export function getActiveDevice(db: Database, diskId: string | number): string | null {
	const pm = db.prepare('SELECT device FROM pool_memberships WHERE disk_id=? AND left_at IS NULL').get(diskId) as {
		device: string;
	} | null;
	return pm ? pm.device : null;
}

// All known disks with their current device path and pool. Backs /config/devices.
export function listDevices(db: Database): unknown[] {
	return db
		.prepare(`
    SELECT d.id, pm.device, d.label, NULLIF(pm.pool, '') AS pool
    FROM disks d
    LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
  `)
		.all();
}

export type TierReading = { at: number; tier: string };

// The transition log over (from, to), led by the reading in force at `from`.
export function tierHistory(db: Database, diskId: number, from: number, to: number): TierReading[] {
	const carry = db
		.prepare(
			'SELECT recorded_at AS at, tier FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1',
		)
		.get(diskId, from) as TierReading | null;
	const rows = db
		.prepare(
			'SELECT recorded_at AS at, tier FROM disk_states WHERE disk_id = ? AND recorded_at > ? AND recorded_at < ? ORDER BY recorded_at',
		)
		.all(diskId, from, to) as TierReading[];
	return carry ? [carry, ...rows] : rows;
}
