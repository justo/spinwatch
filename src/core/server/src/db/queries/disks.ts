import type { Database } from 'bun:sqlite';
import type { DiskStateRow } from '../index';
import { isPresent } from '../../presence';
import { describeDrive } from '@spinwatch/hdddb';

// queryDiskStates returns a disk's state rows newest-first. When `from` is set,
// it also returns the single most recent transition *before* the window as a
// carry-in anchor, so a window containing no transitions (an always-spinning
// drive) still knows what state to paint. The anchor is the oldest row returned.
export function queryDiskStates(
	db: Database,
	diskId: number,
	opts: { from?: number; to?: number; limit?: number },
): DiskStateRow[] {
	// A window is returned whole: truncating it left the anchor's state painted
	// across every dropped row, flipping the whole timeline band on a pan.
	const limit = opts.limit !== undefined ? Math.min(opts.limit, 1000) : opts.from !== undefined ? null : 200;

	let q = 'SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states WHERE disk_id = ?';
	const params: number[] = [diskId];
	if (opts.from !== undefined) {
		q += ' AND recorded_at >= ?';
		params.push(opts.from);
	}
	if (opts.to !== undefined) {
		q += ' AND recorded_at <= ?';
		params.push(opts.to);
	}
	q += ' ORDER BY recorded_at DESC';
	if (limit !== null) q += ` LIMIT ${limit}`;
	const rows = db.prepare(q).all(...params) as DiskStateRow[];

	if (opts.from !== undefined) {
		const anchor = db
			.prepare(`
      SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states
      WHERE disk_id = ? AND recorded_at < ?
      ORDER BY recorded_at DESC LIMIT 1
    `)
			.get(diskId, opts.from) as DiskStateRow | null;
		if (anchor) rows.push(anchor);
	}

	return rows;
}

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
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','start of day')) AS wake_count_today,
      (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
        WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d
    FROM disks d
    JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    WHERE pm.pool NOT IN (SELECT pool FROM disabled_pools)
  `)
		.all() as { last_seen_at: number | null; model: string | null }[];
	// `present` is derived, not stored: a membership stays open after a drive is
	// pulled (#60), so it cannot answer whether the probe still sees the disk.
	return rows.map(r => ({ ...r, present: isPresent(r.last_seen_at, presenceCutoff), profile: describeDrive(r.model) }));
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
		.get(id) as { last_seen_at: number | null; model: string | null } | null;
	return row
		? { ...row, present: isPresent(row.last_seen_at, presenceCutoff), profile: describeDrive(row.model) }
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
