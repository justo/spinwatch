import type { Disk } from '../../../api';

// Bucket label for drives that aren't in a ZFS pool. It is a *display* label, not
// a pool name — nothing on the server is called this. One constant because it is
// simultaneously the panel heading, the `activityByPool` key a panel reads, and
// the grouping key the pages sort by; when those drifted apart, the unpooled
// panel read a key nothing ever wrote.
export const UNPOOLED = 'Unpooled';

/** The bucket a drive belongs to — its pool, or the unpooled bucket. */
export const poolKeyOf = (d: Disk): string => d.pool ?? UNPOOLED;

// Group a drive list into sorted [bucket, drives] sections for a panel stack.
export function poolsOf(drives: Disk[]): [string, Disk[]][] {
	const m = new Map<string, Disk[]>();
	for (const d of drives) {
		const key = poolKeyOf(d);
		const bucket = m.get(key);
		if (bucket) bucket.push(d);
		else m.set(key, [d]);
	}
	return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}
