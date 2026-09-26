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

// One open pool membership, as applyVdevState will look it up: the device path
// a disk is currently registered under, in the pool it is currently in.
export type PoolMember = { pool: string; device: string };

// openPoolMembers reads the memberships a vdev list can be matched against.
// Poolless memberships are excluded — they belong to no `zpool status` output.
export function openPoolMembers(db: Database): PoolMember[] {
	return db
		.prepare("SELECT pool, device FROM pool_memberships WHERE left_at IS NULL AND pool != ''")
		.all() as PoolMember[];
}

// UNRESOLVED is SpinWatch's own word, not zpool's: the pool named a member by a
// path that resolves to no drive we know, and this disk is the member left
// without a leaf. It grades `warning` in vdevSeverity's unrecognised-state
// branch, which is the point — the alternative is leaving the last good reading
// in place, and a drive that reads ONLINE while its pool is missing it is worse
// than one that reads "we cannot tell" (#287).
export const UNRESOLVED = 'UNRESOLVED';
const UNRESOLVED_NOTE = 'zpool named a member SpinWatch could not match to a drive';

// zpool names a member by whatever link ZFS opened it with, and `-L` resolves
// that link only while the device is still there. A path under /dev/disk/ is
// therefore one the probe could not resolve — the device is gone — and so is
// anything that is not a device node at all (a fully removed member is named by
// GUID). Both are candidates for the fallbacks below; a kernel name that simply
// has no membership is somebody else's device and is not. On 25.10 that is the
// cache device: blkid gives it no LABEL, while a SLOG carries the pool's (#310).
function isUnresolvedPath(device: string): boolean {
	return !device.startsWith('/dev/') || device.startsWith('/dev/disk/');
}

// Pools from a probe predating #209 carry no vdev list and contribute nothing,
// which reads as "no opinion" downstream rather than as healthy.
//
// `members` is what makes a failed member attributable at all. Without it every
// leaf is keyed by its own path and a leaf naming a departed drive lands on no
// disk — the #287 bug. With it, three things happen per pool: leaves matching a
// membership key by that membership; a single unplaceable leaf facing a single
// member with no leaf is that member, pool membership being a closed set; and
// beyond that one-to-one case, members left without a leaf are marked
// UNRESOLVED rather than keeping a stale reading.
export function vdevReadingsByDisk(pools: PoolHealth[], members?: PoolMember[]): Map<string, VdevReading> {
	const byDisk = new Map<string, VdevReading>();
	const devicesByPool = new Map<string, string[]>();
	for (const m of members ?? []) {
		devicesByPool.set(m.pool, [...(devicesByPool.get(m.pool) ?? []), m.device]);
	}

	for (const pool of pools) {
		const known = members ? new Set(devicesByPool.get(pool.name) ?? []) : null;
		const claimed = new Set<string>();
		const unplaceable: VdevReading[] = [];

		for (const vdev of pool.vdevs ?? []) {
			if (!vdev.device) continue;
			// A spares row reports availability, not the drive's health: AVAIL is
			// not ONLINE, and an INUSE spare's real state is its data leaf (#310).
			if (vdev.class === 'spare') continue;
			const disk = parentDevice(vdev.device);
			const reading: VdevReading = {
				state: (vdev.state || '').toUpperCase(),
				note: vdev.note ?? '',
				read: vdev.read ?? 0,
				write: vdev.write ?? 0,
				cksum: vdev.cksum ?? 0,
			};
			if (!known || known.has(disk)) {
				byDisk.set(disk, reading);
				claimed.add(disk);
			} else if (isUnresolvedPath(vdev.device)) {
				unplaceable.push(reading);
			}
		}

		if (!known) continue;
		const orphaned = [...known].filter(device => !claimed.has(device));
		if (orphaned.length === 0) continue;

		if (unplaceable.length === 1 && orphaned.length === 1) {
			byDisk.set(orphaned[0]!, unplaceable[0]!);
			continue;
		}
		// Only a leaf in trouble justifies overwriting a member's reading. A
		// pool whose leaves are all ONLINE but whose members are registered
		// under paths zpool does not use (an operator's /dev/disk/by-id
		// allowlist) is an attribution gap, not a fault, and must not be
		// reported as one.
		if (!unplaceable.some(r => r.state !== 'ONLINE')) continue;
		for (const device of orphaned) {
			byDisk.set(device, { state: UNRESOLVED, note: UNRESOLVED_NOTE, read: 0, write: 0, cksum: 0 });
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
