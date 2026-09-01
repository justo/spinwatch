import type { Database } from 'bun:sqlite';
import type { PoolHealth } from './probe-client';

// `zpool status` names members by partition; SpinWatch keys drives by whole
// disk. This is the join, and it must agree with the probe's Go helper of the
// same name (src/probe/internal/drives/device.go) — which normalises blkid
// output the same way — or a vdev never finds its drive.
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
// cleared: absence means the pool's status could not be read, which is not
// evidence the drive recovered.
export function applyVdevState(db: Database, readings: Map<string, VdevReading>): number {
	if (readings.size === 0) return 0;
	const stmt = db.prepare(`
    UPDATE disks SET vdev_state = ?, vdev_note = ?, vdev_read = ?, vdev_write = ?, vdev_cksum = ?
    WHERE id = (SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL)
  `);
	let updated = 0;
	for (const [device, reading] of readings) {
		updated += stmt.run(reading.state, reading.note, reading.read, reading.write, reading.cksum, device).changes;
	}
	return updated;
}
