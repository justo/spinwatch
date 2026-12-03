import { describe, test, expect } from 'vitest';
import type { FleetPower, FleetPowerDrive } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { livePower, powerSaved } from './statCards';

const disk = (id: number, extra: Partial<Disk> = {}): Disk =>
	({ id, pool: 'tank', present: true, current_tier: 'spinning', ...extra }) as Disk;

const drive = (disk_id: number, watts: number | null, totals: Partial<FleetPowerDrive['totals']> = {}, now = {}) =>
	({
		disk_id,
		now: { reading: 'IDLE', since: 0, watts, lower_bound: false, ...now },
		totals: {
			used_wh: 50,
			saved_wh: 25,
			no_standby_wh: 100,
			standby_seconds: 0,
			observed_seconds: 0,
			wakes: 0,
			caveats: [],
			...totals,
		},
		day: [],
	}) as FleetPowerDrive;

const fleet = (drives: FleetPowerDrive[]): FleetPower => ({ from: 0, to: 1, drives });

describe('livePower', () => {
	test('sums the current wattage and says how many drives it covers', () => {
		const f = livePower(fleet([drive(1, 5.5), drive(2, 0.8)]), [disk(1), disk(2), disk(3)]);
		expect(f).toMatchObject({ value: '6.3', unit: 'W', note: '2 of 3 drives', estimated: false });
	});

	test('a lower bound reads ≥ and typical wattage marks it estimated', () => {
		const f = livePower(fleet([drive(1, 5, {}, { lower_bound: true, typical: true })]), [disk(1)]);
		expect(f.value).toBe('≥ 5.0');
		expect(f.estimated).toBe(true);
		expect(f.note).toBeUndefined();
	});

	test('absent and never-read drives are not counted', () => {
		const disks = [disk(1), disk(2, { present: false }), disk(3, { current_tier: 'unsupported' })];
		expect(livePower(fleet([drive(1, 4)]), disks).note).toBeUndefined();
	});

	test('profiled drives with no reading say so rather than blaming wattage data', () => {
		const noReading = { reading: null, since: null };
		expect(livePower(fleet([drive(1, null, {}, noReading)]), [disk(1)]).note).toBe('no live reading');
		expect(livePower(fleet([drive(1, null, { caveats: ['no_profile'] }, noReading)]), [disk(1)]).note).toBe(
			'no wattage data',
		);
	});

	test('an available but unpriced reading reports missing wattage data', () => {
		expect(livePower(fleet([drive(1, null, { caveats: ['no_profile'] })]), [disk(1)]).note).toBe('no wattage data');
		expect(livePower(fleet([drive(1, null, { caveats: ['unpriced_state'] })]), [disk(1)]).note).toBe('no wattage data');
		expect(livePower(fleet([]), [disk(1)]).note).toBe('no wattage data');
	});
});

describe('powerSaved', () => {
	test('sums savings and states the share below no-standby', () => {
		const f = powerSaved(fleet([drive(1, 1), drive(2, 1)]), [disk(1), disk(2)]);
		expect(f).toMatchObject({ value: '50', unit: 'Wh', note: '25% below no-standby', estimated: false });
	});

	test('unpriced drives are named, typical figures mark it estimated', () => {
		const f = powerSaved(fleet([drive(1, 1, { typical: { saved: true } })]), [disk(1), disk(2)]);
		expect(f.note).toBe('25% below no-standby · 1 of 2 drives');
		expect(f.estimated).toBe(true);
	});

	test('no priced drive is a dash', () => {
		expect(powerSaved(fleet([]), [disk(1)]).value).toBe('—');
	});
});
