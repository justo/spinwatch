import { expect, test } from 'bun:test';
import { typicalDrivePower } from './index';
import { typicalPower } from './typical';

test('ratios are medians against each variant’s idle draw, IDLE_A when IDLE is absent', () => {
	const t = typicalPower([
		{ match: 'a', wattage: { IDLE: 4, ACTIVE: 6, STANDBY: 1 } },
		{ match: 'b', wattage: { IDLE_A: 5, ACTIVE: 7.5 } },
		{ match: 'c', wattage: { IDLE: 6, ACTIVE: 9 } },
		{ match: 'd', wattage: { IDLE: 2, ACTIVE: 4 } },
		{ match: 'e', wattage: { IDLE: 10, ACTIVE: 15 } },
		{ match: 'f', wattage: { STANDBY: 1 } },
	]);
	expect(t.variants).toBe(5);
	expect(t.idle_w).toBe(5);
	expect(t.ratios.ACTIVE).toEqual({ ratio: 1.5, n: 5 });
	expect(t.ratios.STANDBY).toBeUndefined();
});

test('the shipped database yields ACTIVE above idle above standby', () => {
	const t = typicalDrivePower();
	expect(t.variants).toBeGreaterThan(100);
	expect(t.ratios.ACTIVE!.ratio).toBeGreaterThan(1);
	expect(t.ratios.STANDBY!.ratio).toBeLessThan(t.ratios.IDLE_C?.ratio ?? 1);
});
