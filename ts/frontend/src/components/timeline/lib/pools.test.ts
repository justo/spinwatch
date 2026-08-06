import { describe, it, expect } from 'vitest';
import type { Disk } from '../../../api';
import { poolsOf, poolKeyOf, UNPOOLED } from './pools';

const disk = (id: number, device: string, pool: string | null): Disk =>
	({ id, device, pool, serial: `SER-${id}` }) as Disk;

describe('poolKeyOf', () => {
	it('uses the pool name when the drive is in one', () => {
		expect(poolKeyOf(disk(1, '/dev/sda', 'tank'))).toBe('tank');
	});

	it('buckets a pool-less drive under the unpooled label', () => {
		expect(poolKeyOf(disk(2, '/dev/sdb', null))).toBe(UNPOOLED);
	});
});

describe('poolsOf', () => {
	it('groups by pool and sorts the buckets by name', () => {
		const out = poolsOf([disk(1, '/dev/sda', 'tank'), disk(2, '/dev/sdb', 'backup'), disk(3, '/dev/sdc', 'tank')]);
		expect(out.map(([name, ds]) => [name, ds.length])).toEqual([
			['backup', 1],
			['tank', 2],
		]);
	});

	it('collects pool-less drives into one unpooled bucket', () => {
		const out = poolsOf([disk(1, '/dev/sda', null), disk(2, '/dev/sdb', 'tank'), disk(3, '/dev/sdc', null)]);
		expect(out.find(([name]) => name === UNPOOLED)?.[1]).toHaveLength(2);
	});
});
