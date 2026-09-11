import type { Database } from 'bun:sqlite';
import type { PoolHealth } from './probe-client';

// `zpool status` names members by partition; SpinWatch keys drives by whole
// disk. This is the join, and it must agree with the probe's Go helper of the
// same name (src/probe/internal/drives/device.go) — which normalises blkid
// output the same way — or a vdev never finds its drive.
//
// UNVALIDATED(#283): the two implementations are kept in step by review, not by
// a shared fixture list, and neither has seen this array's real device names.
export function parentDevice(device: string): string {
	// NVMe first: a namespace ends in digits without being a partition.
	// /dev/nvme0n1 IS the disk, and blind digit-stripping turns it into
	// /dev/nvme0n, which does not exist.
	const namespace = /^(.*nvme\d+n\d+)(?:p\d+)?$/.exec(device);
	if (namespace) return namespace[1]!;

	let lastNonDigit = device.length - 1;
	while (lastNonDigit >= 0 && isDigit(device[lastNonDigit]!)) lastNonDigit--;
	if (lastNonDigit >= device.length - 1) return device; // already a whole disk

	// mmcblk0p1, md0p1, loop0p1: a `p` after a digit separates the partition
	// number. Without this they strip to /dev/mmcblk0p, which exists nowhere.
	if (device[lastNonDigit] === 'p' && lastNonDigit > 0 && isDigit(device[lastNonDigit - 1]!)) {
		return device.slice(0, lastNonDigit);
	}
	return device.slice(0, lastNonDigit + 1);
}

const isDigit = (c: string): boolean => c >= '0' && c <= '9';

// Counters ride along with the state they belong to. They never decide severity
// — that is the state string's job — but they turn "FAULTED" into "FAULTED, and
// here is how much it has been failing".
export type VdevReading = { state: string; note: string; read: number; write: number; cksum: number };

// Pools from a probe predating #209 carry no vdev list and contribute nothing,
// which reads as "no opinion" downstream rather than as healthy.
export function vdevReadingsByDisk(pools: PoolHealth[]): Map<string, VdevReading> {
	const byDisk = new Map<string, VdevReading>();
	for (const pool of pools) {
		for (const vdev of pool.vdevs ?? []) {
			if (!vdev.device) continue;
			byDisk.set(parentDevice(vdev.device), {
				state: (vdev.state || '').toUpperCase(),
				note: vdev.note ?? '',
				read: vdev.read ?? 0,
				write: vdev.write ?? 0,
				cksum: vdev.cksum ?? 0,
			});
		}
	}
	return byDisk;
}

// Only disks with an open membership on a reported device are touched. A drive
// the probe did not mention keeps its previous reading rather than being
// cleared: absence is an unreadable pool, not a recovered drive.
//
// Changes also append to vdev_state_history — see src/core/server/CLAUDE.md.
export function applyVdevState(db: Database, readings: Map<string, VdevReading>, now?: number): number {
	if (readings.size === 0) return 0;
	const at = now ?? Math.floor(Date.now() / 1000);

	const current = db.prepare(`
    SELECT d.id AS disk_id, m.pool AS pool, d.vdev_state AS state, d.vdev_note AS note,
           d.vdev_read AS read, d.vdev_write AS write, d.vdev_cksum AS cksum
    FROM pool_memberships m JOIN disks d ON d.id = m.disk_id
    WHERE m.device = ? AND m.left_at IS NULL
  `);
	const update = db.prepare(`
    UPDATE disks SET vdev_state = ?, vdev_note = ?, vdev_read = ?, vdev_write = ?, vdev_cksum = ?
    WHERE id = ?
  `);
	const history = db.prepare(`
    INSERT INTO vdev_state_history (disk_id, pool, state, note, vdev_read, vdev_write, vdev_cksum, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

	let updated = 0;
	return db.transaction(() => {
		for (const [device, reading] of readings) {
			const row = current.get(device) as {
				disk_id: number;
				pool: string;
				state: string;
				note: string;
				read: number;
				write: number;
				cksum: number;
			} | null;
			if (!row) continue;

			// A moving counter is a change even when the state holds: state-only
			// rows would collapse a whole decline into one entry.
			const changed =
				row.state !== reading.state ||
				row.note !== reading.note ||
				row.read !== reading.read ||
				row.write !== reading.write ||
				row.cksum !== reading.cksum;
			if (!changed) continue;

			update.run(reading.state, reading.note, reading.read, reading.write, reading.cksum, row.disk_id);
			history.run(row.disk_id, row.pool, reading.state, reading.note, reading.read, reading.write, reading.cksum, at);
			updated++;
		}
		return updated;
	})();
}
