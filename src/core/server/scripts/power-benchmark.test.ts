import { expect, test } from 'bun:test';
import type { DriveSpec, DriveVariant } from '@spinwatch/shared';
import { Cohorts, publishedTables, runBenchmark, sameMeasurement } from './power-benchmark';

const full = { ACTIVE: 7.5, IDLE: 4.4, IDLE_C: 2.3, STANDBY: 0.8 };
const variant = (match: string, wattage: DriveVariant['wattage']): DriveVariant => ({ match, rpm: 7200, wattage });
const specs: DriveSpec[] = [
	{ name: 'Example A', match: '^A', variants: [variant('^A1$', full), variant('^A2$', { ...full })] },
	{ name: 'Example B', match: '^B', variants: [variant('^B1$', { ...full })] },
	{ name: 'Example C', match: '^C', variants: [variant('^C1$', { IDLE_A: 4.4, STANDBY: 0.8 })] },
	{
		name: 'Example D',
		match: '^D',
		variants: [5, 6, 7, 8, 9].map(w => variant(`^D${w}$`, { ACTIVE: w + 2, IDLE: w, STANDBY: w / 8 })),
	},
];

test('a partial or rebadged copy of a table counts as the same measurement', () => {
	expect(sameMeasurement(full, { IDLE_A: 4.4, STANDBY: 0.8 })).toBe(true);
	expect(sameMeasurement(full, { ...full, STANDBY: 0.9 })).toBe(false);
	expect(sameMeasurement(full, { STANDBY: 0.8, SLEEP: 0.8 })).toBe(false);
});

test('holding out a table removes its copies from every family', () => {
	const tables = publishedTables(specs);
	const names = new Cohorts(tables, specs).training(tables[0]!, 'Example A', 'group').map(e => e.spec.name);
	expect(names).toEqual(Array(5).fill('Example D'));
});

test('model weights follow the models in each family, not the variant entries', () => {
	const [a1, a2] = specs[0]!.variants!;
	const b1 = specs[1]!.variants![0]!;
	const weights = (models?: Map<DriveVariant, number>) =>
		Object.fromEntries(
			runBenchmark('group', ['shipping'], { specs, models })
				.filter(c => c.scenario === 'unrecognised' && c.state === 'ACTIVE' && c.table === 0)
				.map(c => [c.family, c.weight]),
		);
	expect(weights()).toEqual({ 'Example A': 0.5, 'Example B': 0.5 });
	expect(
		weights(
			new Map([
				[a1!, 6],
				[a2!, 1],
				[b1, 2],
			]),
		),
	).toEqual({ 'Example A': 7, 'Example B': 2 });
	expect(weights(new Map([[a1!, 6]]))).toEqual({ 'Example A': 6 });
});
