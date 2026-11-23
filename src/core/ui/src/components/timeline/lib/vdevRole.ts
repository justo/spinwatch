import type { Disk } from '../../../api';

// zpool's own section order, so a pool reads top to bottom as `zpool status` does.
const ROLE_ORDER = ['data', 'dedup', 'special', 'log', 'cache', 'spare'];

// A disk's role and vdev as one short chip (#310): its vdev for a data disk
// ("raidz2-0"; "stripe" for a single-disk vdev), its role otherwise ("log · mirror-1").
// Null while either is unknown, so an older probe never reads as `stripe`.
export function vdevRoleLabel(d: Pick<Disk, 'vdev_class' | 'vdev_group'>): string | null {
	if (!d.vdev_class) return null;
	if (d.vdev_class === 'data') return d.vdev_group == null ? null : d.vdev_group || 'stripe';
	return d.vdev_group ? `${d.vdev_class} · ${d.vdev_group}` : d.vdev_class;
}

// zpool numbers top-level vdevs in order ("mirror-10" after "mirror-2"); a
// single-disk vdev carries no name, so it sorts after the named ones.
function roleRank(c: string | null | undefined): number {
	const i = c ? ROLE_ORDER.indexOf(c) : -1;
	return i < 0 ? ROLE_ORDER.length : i;
}

function vdevIndex(group: string | null | undefined): number {
	const m = group ? /-(\d+)$/.exec(group) : null;
	return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

// Members grouped by role, then vdev, keeping each group's incoming order.
export function byVdev<T extends { drive: Pick<Disk, 'vdev_class' | 'vdev_group'> }>(members: T[]): T[] {
	return members
		.map((m, i) => ({ m, i }))
		.sort(
			(a, b) =>
				roleRank(a.m.drive.vdev_class) - roleRank(b.m.drive.vdev_class) ||
				vdevIndex(a.m.drive.vdev_group) - vdevIndex(b.m.drive.vdev_group) ||
				(a.m.drive.vdev_group ?? '').localeCompare(b.m.drive.vdev_group ?? '') ||
				a.i - b.i,
		)
		.map(x => x.m);
}

// "+1 cache SSD · +2 special SSDs": the members SpinWatch sees but never monitors.
export function ssdSummary(ssds: { class: string; count: number }[] | undefined): string | null {
	const parts = (ssds ?? [])
		.filter(s => s.count > 0)
		.sort((a, b) => roleRank(a.class) - roleRank(b.class))
		.map(s => `+${s.count} ${s.class} SSD${s.count === 1 ? '' : 's'}`);
	return parts.length > 0 ? parts.join(' · ') : null;
}
