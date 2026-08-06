import type { Disk } from '../../../api';

// Heading for drives we monitor but cannot associate with a pool. It is a
// statement about our knowledge, not about the disk: with DEVICES unset the
// monitored set *is* the blkid pool-member map, so this bucket is unreachable;
// with DEVICES set it almost always means an allowlist entry that didn't resolve
// to a pool member (see #189). The disks are fully monitored either way — only
// the pool-keyed readings are missing.
export const POOL_UNKNOWN_LABEL = 'Unknown';

// Section key for that bucket. ZFS requires a pool name to begin with a letter
// (`poolPattern` in probe/internal/hostcmd), so a leading colon cannot collide
// with a real pool — the bucket can never swallow a pool that happens to be
// named "Unknown".
export const POOL_UNKNOWN_KEY = ':pool-unknown';

// One card in a timeline stack.
export interface PoolSection {
	/** Stable React key + `activityByPool` key. */
	key: string;
	/** Heading text. */
	label: string;
	/**
	 * False when the section's drives are not actually one pool. Callers use it to
	 * suppress every pool-level reading — there is no aggregate to state.
	 */
	isPool: boolean;
	drives: Disk[];
}

// Group a drive list into the sections a timeline stack renders: one per pool,
// sorted by name, with the pool-unknown bucket last (it is an edge case, not a
// peer of the real pools). Drives whose pool is null land in that bucket — the
// browser API reports an unresolved pool as null, never '' (see the NULLIF in
// web's disk queries), so a plain null check is the whole test.
export function poolSections(drives: Disk[]): PoolSection[] {
	const byPool = new Map<string, Disk[]>();
	const unknown: Disk[] = [];

	for (const d of drives) {
		if (d.pool === null) {
			unknown.push(d);
			continue;
		}
		const bucket = byPool.get(d.pool);
		if (bucket) bucket.push(d);
		else byPool.set(d.pool, [d]);
	}

	const sections: PoolSection[] = [...byPool.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([pool, ds]) => ({ key: pool, label: pool, isPool: true, drives: ds }));

	if (unknown.length > 0) {
		sections.push({ key: POOL_UNKNOWN_KEY, label: POOL_UNKNOWN_LABEL, isPool: false, drives: unknown });
	}
	return sections;
}
