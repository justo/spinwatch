import type { Database } from 'bun:sqlite';
import type { PoolHealth } from './probe-client';

// These whole-disk names end in a digit, so a trailing digit cannot mark their
// partitions; a `p` does (nvme0n1p1, mmcblk0p1, md0p1, loop0p1, nbd0p1).
const DIGIT_ENDED_DISK = /^((?:.*\/)?(?:nvme\d+n\d+|mmcblk\d+|md\d+|loop\d+|nbd\d+))(?:p\d+)?$/;
const SEPARATED_PARTITION = /^(.*\d)p\d+$/;

// `zpool status` names members by partition; SpinWatch keys drives by whole
// disk. This is the join, and it must agree with the probe's Go ParentDevice or a
// vdev never finds its drive; both are tested against one case list (#277).
export function parentDevice(device: string): string {
	const disk = DIGIT_ENDED_DISK.exec(device) ?? SEPARATED_PARTITION.exec(device);
	if (disk) return disk[1]!;
	return device.replace(/\d+$/, '');
}

export type PoolMember = { pool: string; device: string };

// openPoolMembers reads the memberships a vdev list can be matched against.
// Poolless memberships are excluded — they belong to no `zpool status` output.
export function openPoolMembers(db: Database): PoolMember[] {
	return db
		.prepare("SELECT pool, device FROM pool_memberships WHERE left_at IS NULL AND pool != ''")
		.all() as PoolMember[];
}

export function isUnresolvedPath(device: string): boolean {
	return !device.startsWith('/dev/') || device.startsWith('/dev/disk/');
}

// A failed pool read leaves the last colour intact. When the layout is known,
// only a leaf matching this pool and whole disk can give a member a colour.
export function applyVdevState(
	db: Database,
	pools: PoolHealth[],
	pendingIdentity?: ReadonlyMap<string, unknown>,
): void {
	const states = new Map<string, Map<string, string>>();
	for (const pool of pools) {
		if (pool.unreadable || !pool.vdevs) continue;
		const leaves = new Map<string, string>();
		for (const leaf of pool.vdevs) {
			if (leaf.device && !isUnresolvedPath(leaf.device)) {
				leaves.set(parentDevice(leaf.device), (leaf.state || '').toUpperCase());
			}
		}
		states.set(pool.name, leaves);
	}
	if (!states.size) return;
	const update = db.prepare(`
		UPDATE disks SET vdev_state = ?1
		WHERE id = (SELECT disk_id FROM pool_memberships WHERE pool = ?2 AND device = ?3 AND left_at IS NULL)
		  AND vdev_state != ?1
	`);
	db.transaction(() => {
		for (const { pool, device } of openPoolMembers(db)) {
			if (pendingIdentity?.has(device)) continue;
			const leaves = states.get(pool);
			if (leaves) update.run(leaves.get(device) ?? '', pool, device);
		}
	})();
}
