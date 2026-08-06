import { describe, it, expect } from 'vitest';
import type { Disk } from '../../../api';
import { poolSections, POOL_UNKNOWN_KEY, POOL_UNKNOWN_LABEL } from './pools';

const disk = (id: number, device: string, pool: string | null): Disk =>
	({ id, device, pool, serial: `SER-${id}` }) as Disk;

describe('poolSections', () => {
	it('groups by pool and sorts the sections by name', () => {
		const out = poolSections([disk(1, '/dev/sda', 'tank'), disk(2, '/dev/sdb', 'backup'), disk(3, '/dev/sdc', 'tank')]);
		expect(out.map(s => [s.label, s.drives.length])).toEqual([
			['backup', 1],
			['tank', 2],
		]);
		expect(out.every(s => s.isPool)).toBe(true);
	});

	it('omits the unknown section when every drive has a pool', () => {
		const out = poolSections([disk(1, '/dev/sda', 'tank')]);
		expect(out.some(s => !s.isPool)).toBe(false);
	});

	it('collects pool-less drives into one non-pool section, last', () => {
		const out = poolSections([disk(1, '/dev/sda', null), disk(2, '/dev/sdb', 'tank'), disk(3, '/dev/sdc', null)]);
		const last = out[out.length - 1];
		expect(last.label).toBe(POOL_UNKNOWN_LABEL);
		expect(last.isPool).toBe(false);
		expect(last.drives).toHaveLength(2);
	});

	it('sorts the unknown section last even when its label would sort first', () => {
		// "Unknown" < "tank" under localeCompare, so name ordering alone would put the
		// bucket above a real pool. It is an edge case, not a peer.
		const out = poolSections([disk(1, '/dev/sda', null), disk(2, '/dev/sdb', 'tank')]);
		expect(out.map(s => s.label)).toEqual(['tank', POOL_UNKNOWN_LABEL]);
	});

	it('keeps a real pool named "Unknown" separate from the bucket', () => {
		// ZFS pool names must begin with a letter, so the sentinel key cannot collide —
		// the bucket can never swallow a pool that happens to share its heading.
		const out = poolSections([disk(1, '/dev/sda', 'Unknown'), disk(2, '/dev/sdb', null)]);
		expect(out).toHaveLength(2);
		const real = out.find(s => s.isPool)!;
		const bucket = out.find(s => !s.isPool)!;
		expect(real.key).toBe('Unknown');
		expect(bucket.key).toBe(POOL_UNKNOWN_KEY);
		expect(real.drives).toHaveLength(1);
		expect(bucket.drives).toHaveLength(1);
	});
});
