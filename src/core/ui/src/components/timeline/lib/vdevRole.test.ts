import { describe, expect, test } from 'vitest';
import { byVdev, ssdSummary, vdevRoleLabel } from './vdevRole';

describe('vdevRoleLabel', () => {
	test('names a data disk by its vdev, any other role by role and vdev', () => {
		expect(vdevRoleLabel({ vdev_class: 'data', vdev_group: 'raidz2-0' })).toBe('raidz2-0');
		expect(vdevRoleLabel({ vdev_class: 'data', vdev_group: '' })).toBe('stripe');
		expect(vdevRoleLabel({ vdev_class: 'data', vdev_group: null })).toBeNull();
		expect(vdevRoleLabel({ vdev_class: 'log', vdev_group: 'mirror-1' })).toBe('log · mirror-1');
		expect(vdevRoleLabel({ vdev_class: 'cache', vdev_group: null })).toBe('cache');
		expect(vdevRoleLabel({ vdev_class: null, vdev_group: null })).toBeNull();
	});
});

describe('byVdev', () => {
	test('orders by role as zpool does, then vdev, keeping order within one', () => {
		const m = (id: string, vdev_class: string | null, vdev_group: string | null = null) => ({
			id,
			drive: { vdev_class, vdev_group },
		});
		const got = byVdev([
			m('cache', 'cache'),
			m('b', 'data', 'mirror-1'),
			m('log', 'log', 'mirror-2'),
			m('a', 'data', 'mirror-0'),
			m('unknown', null),
			m('a2', 'data', 'mirror-0'),
		]).map(x => x.id);
		expect(got).toEqual(['a', 'a2', 'b', 'log', 'cache', 'unknown']);
	});

	test('orders vdevs by zpool index, single-disk vdevs after named ones', () => {
		const m = (id: string, vdev_group: string | null) => ({ id, drive: { vdev_class: 'data', vdev_group } });
		const got = byVdev([m('stripe', ''), m('m10', 'mirror-10'), m('m2', 'mirror-2'), m('rz', 'raidz2-0')]).map(
			x => x.id,
		);
		expect(got).toEqual(['rz', 'm2', 'm10', 'stripe']);
	});
});

describe('ssdSummary', () => {
	test('counts SSDs per role, pluralised, or says nothing', () => {
		expect(
			ssdSummary([
				{ class: 'dedup', count: 2 },
				{ class: 'cache', count: 1 },
			]),
		).toBe('+2 dedup SSDs · +1 cache SSD');
		expect(ssdSummary([])).toBeNull();
		expect(ssdSummary(undefined)).toBeNull();
	});
});
