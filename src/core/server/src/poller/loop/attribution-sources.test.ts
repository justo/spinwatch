import { describe, expect, test } from 'bun:test';
import { poolWatchPaths } from './attribution-sources';

const MOUNTS = {
	'/mnt/tank/foobar': 'tank/foobar',
	'/mnt/tank/backups': 'tank/backups',
	'/mnt/pool2/apps': 'pool2/apps',
	'/var/log': 'freenas-boot/ROOT/25.10.6/var/log',
};
const ALL = Object.keys(MOUNTS);

describe('poolWatchPaths', () => {
	test('asks only for the woken pool’s mount points', () => {
		expect(poolWatchPaths(ALL, 'tank', MOUNTS).sort()).toEqual(['/mnt/tank/backups', '/mnt/tank/foobar']);
	});

	test('a pool-less drive has nothing to narrow by', () => {
		expect(poolWatchPaths(ALL, null, MOUNTS)).toEqual(ALL);
	});

	// A stale or empty table must cost precision, not the whole attribution —
	// the scope stage still drops what it can place.
	test('falls back to every path when the table places none of them', () => {
		expect(poolWatchPaths(ALL, 'tank', {})).toEqual(ALL);
		expect(poolWatchPaths(ALL, 'newpool', MOUNTS)).toEqual(ALL);
	});
});
