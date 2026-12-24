import { describe, expect, test } from 'bun:test';
import type { TypicalPower } from '@spinwatch/hdddb';
import type { PowerLevel, PowerStateRow, RawPowerState } from '@spinwatch/shared';
import { withGuesses, withTypicalWattage } from './guess';

const typical: TypicalPower = {
	idle_w: 5,
	variants: 100,
	ratios: {
		ACTIVE: { ratio: 1.5, n: 90 },
		IDLE: { ratio: 1, n: 100 },
		IDLE_B: { ratio: 0.75, n: 40 },
		STANDBY: { ratio: 0.15, n: 80 },
	},
};

const row = (s: RawPowerState, seconds = 60): PowerStateRow => ({
	reading: s,
	priced_as: s,
	tier: 'spinning',
	split: false,
	assumed: false,
	seconds,
	watts: null,
	wh: null,
});

const at = (levels: PowerLevel[], s: RawPowerState) => levels.find(l => l.state === s);

describe('withGuesses', () => {
	test('rounding equal idle estimates cannot force a lower power level down', () => {
		const profile = {
			...typical,
			ratios: { ...typical.ratios, IDLE_A: { ratio: 1, n: 80 } },
		};
		const { wattage } = withTypicalWattage({ ACTIVE: 5.39 }, profile);
		expect(wattage).toMatchObject({ IDLE: 3.59, IDLE_A: 3.59, IDLE_B: 2.7, STANDBY: 0.54 });
	});

	test('scales the typical ratios to the drive’s own idle draw', () => {
		const levels = withGuesses(
			[
				{ state: 'ACTIVE', watts: null, used: true },
				{ state: 'IDLE', watts: 8, used: true },
			],
			[row('ACTIVE'), row('IDLE'), row('STANDBY')],
			typical,
		);
		expect(at(levels, 'ACTIVE')!.guess).toBe(12);
		expect(at(levels, 'STANDBY')).toMatchObject({ state: 'STANDBY', watts: null, used: true, guess: 1.2 });
		expect(levels.map(l => l.state)).toEqual(['ACTIVE', 'IDLE', 'STANDBY']);
	});

	test('a drive with no database entry is drawn from the typical drive', () => {
		const levels = withGuesses([], [row('IDLE'), row('STANDBY')], typical);
		expect(levels).toMatchObject([
			{ state: 'IDLE', watts: null, used: true, guess: 5 },
			{ state: 'STANDBY', watts: null, used: true, guess: 0.75 },
		]);
	});

	test('a guess never crosses a known neighbour', () => {
		const levels = withGuesses(
			[
				{ state: 'IDLE', watts: 5, used: true },
				{ state: 'IDLE_B', watts: null, used: true },
				{ state: 'STANDBY', watts: 4.5, used: true },
			],
			[row('IDLE_B')],
			typical,
		);
		expect(at(levels, 'IDLE_B')!.guess).toBe(4.75);
	});

	test('guessed levels keep their order among themselves', () => {
		const levels = withGuesses(
			[
				{ state: 'ACTIVE', watts: null, used: true },
				{ state: 'IDLE', watts: null, used: true },
				{ state: 'IDLE_B', watts: null, used: true },
				{ state: 'STANDBY', watts: 9, used: true },
			],
			[],
			typical,
		);
		const w = (s: RawPowerState) => at(levels, s)!.guess!;
		expect(w('ACTIVE')).toBeGreaterThan(w('IDLE'));
		expect(w('IDLE')).toBeGreaterThan(w('IDLE_B'));
		expect(w('IDLE_B')).toBeGreaterThan(9);
	});

	test('a state with too few samples gets no guess', () => {
		const levels = withGuesses([{ state: 'IDLE', watts: 5, used: true }], [row('IDLE_C')], typical);
		expect(at(levels, 'IDLE_C')!.guess).toBeNull();
	});
});
