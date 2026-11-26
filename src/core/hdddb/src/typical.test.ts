import { expect, test } from 'bun:test';
import { typicalDrivePower } from './index';
import { comparablePower, distinctPowerProfiles, typicalPower } from './typical';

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

test('family ratios need distinct profiles for the specific state and RPM only fills the idle baseline', () => {
	const variants = [4, 5, 6, 7, 8].map((IDLE, i) => ({
		match: String(i),
		wattage: { IDLE, ACTIVE: IDLE * 2, ...(i === 0 ? { STANDBY: 1 } : {}) },
	}));
	const duplicates = Array.from({ length: 6 }, (_, i) => ({ ...variants[0]!, match: `duplicate${i}` }));
	const family = typicalPower(distinctPowerProfiles([...variants, ...duplicates]));
	const rpm = typicalPower(variants.map(v => ({ ...v, wattage: { IDLE: v.wattage.IDLE + 1 } })));
	const global = typicalPower(variants.map(v => ({ ...v, wattage: { IDLE: 10, ACTIVE: 15, STANDBY: 1 } })));
	const estimate = comparablePower(global, family, rpm);
	expect(estimate.idleBasis).toBe('family');
	expect(estimate.ratios.ACTIVE).toEqual({ ratio: 2, n: 5, family: true });
	expect(estimate.ratios.STANDBY).toEqual(global.ratios.STANDBY);
	const sparse = typicalPower(distinctPowerProfiles(duplicates));
	expect(comparablePower(global, sparse, rpm)).toMatchObject({ idle_w: 7, idleBasis: 'rpm', ratios: global.ratios });
	expect(comparablePower(global, sparse).idle_w).toBe(10);
});
