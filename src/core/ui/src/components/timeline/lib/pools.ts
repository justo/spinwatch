import type { Disk } from '../../../api';

// A statement about our knowledge, not about the disk. A current probe reports
// only pool members, so only a disk registered by a probe that still read the
// DEVICES allowlist (removed in #387) lands here — kept so that history renders.
export const POOL_UNKNOWN_LABEL = 'Unknown';

// ZFS requires a pool name to begin with a letter (`poolPattern` in
// probe/internal/hostcmd/validate.go), so a leading colon cannot collide with a
// real pool named "Unknown".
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

// One section per pool, sorted by name, with the pool-unknown bucket last: an
// edge case, not a peer of the real pools. The browser API reports an unresolved
// pool as null, never '' (see the NULLIF in the disk queries), so a plain null
// check is the whole test.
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
