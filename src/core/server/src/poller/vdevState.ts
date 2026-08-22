import type { Database } from 'bun:sqlite';
import type { PoolHealth } from './probe-client';

// parentDevice maps a partition path to its whole disk: /dev/sda1 → /dev/sda,
// /dev/nvme0n1p2 → /dev/nvme0n1. Mirrors the probe's Go helper of the same name
// (src/probe/internal/drives/pool.go), which normalises blkid output the same
// way — the two must agree or a vdev never finds its drive.
//
// `zpool status` names members by partition; SpinWatch keys drives by whole
// disk. This is the join.
export function parentDevice(dev: string): string {
	// NVMe first: a namespace ends in digits without being a partition.
	// /dev/nvme0n1 IS the disk; /dev/nvme0n1p2 is its second partition. Blind
	// digit-stripping turns the former into /dev/nvme0n, which does not exist —
	// so the scheme has to be recognised rather than guessed at.
	const nvme = /^(.*nvme\d+n\d+)(?:p\d+)?$/.exec(dev);
	if (nvme) return nvme[1]!;
	// sd*/hd*/vd*: trailing digits are always a partition number.
	let i = dev.length - 1;
	while (i >= 0 && dev[i]! >= '0' && dev[i]! <= '9') i--;
	if (i >= dev.length - 1) return dev; // no trailing digits: already a disk
	// mmcblk0p1, md0p1, loop0p1: a `p` after a digit separates the partition
	// number. Without this they strip to /dev/mmcblk0p, which exists nowhere.
	if (dev[i] === 'p' && i > 0 && dev[i - 1]! >= '0' && dev[i - 1]! <= '9') return dev.slice(0, i);
	return dev.slice(0, i + 1);
}

// A drive's current ZFS state, keyed by whole-disk path. Counters ride along
// with the state they belong to: they never decide severity (that is the state
// string's job) but they are what turns "FAULTED" into "FAULTED, and here is how
// much it has been failing".
export type VdevReading = { state: string; note: string; read: number; write: number; cksum: number };

// vdevReadingsByDisk flattens a /pools response into one reading per whole
// disk. Pools from a probe predating #209 carry no vdev list and contribute
// nothing, which reads as "no opinion" downstream rather than as healthy.
export function vdevReadingsByDisk(pools: PoolHealth[]): Map<string, VdevReading> {
	const out = new Map<string, VdevReading>();
	for (const pool of pools) {
		for (const v of pool.vdevs ?? []) {
			if (!v.device) continue;
			out.set(parentDevice(v.device), {
				state: (v.state || '').toUpperCase(),
				note: v.note ?? '',
				read: v.read ?? 0,
				write: v.write ?? 0,
				cksum: v.cksum ?? 0,
			});
		}
	}
	return out;
}

// applyVdevState stamps each disk's current ZFS state onto its row.
//
// Only disks with an open membership on a reported device are touched. A drive
// the probe did not mention keeps its previous reading rather than being
// cleared: absence here means the pool's status could not be read, which is not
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
