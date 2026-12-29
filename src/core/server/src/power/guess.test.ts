import { describe, expect, test } from 'bun:test';
import type { TypicalPower } from '@spinwatch/hdddb';
import type { PowerLevel, PowerStateRow, RawPowerState } from '@spinwatch/shared';
import { wattEstimates, withGuesses, withTypicalWattage } from './guess';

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

	test('a guess that would cross a known neighbour takes its wattage', () => {
		const levels = withGuesses(
			[
				{ state: 'IDLE', watts: 5, used: true },
				{ state: 'IDLE_B', watts: null, used: true },
				{ state: 'STANDBY', watts: 4.5, used: true },
			],
			[row('IDLE_B')],
			typical,
		);
		expect(at(levels, 'IDLE_B')!.guess).toBe(4.5);
	});

	describe('with low-power ratios out of order', () => {
		const profile: TypicalPower = {
			...typical,
			ratios: {
				...typical.ratios,
				IDLE_C: { ratio: 0.53, n: 98 },
				STANDBY_Y: { ratio: 0.58, n: 30 },
				STANDBY_Z: { ratio: 0.18, n: 104 },
				SLEEP: { ratio: 0.16, n: 90 },
			},
		};

		test('the states below a conflict do not shrink', () => {
			expect(withTypicalWattage(null, profile).wattage).toMatchObject({
				IDLE_C: 2.65,
				STANDBY_Y: 2.65,
				STANDBY: 0.75,
				STANDBY_Z: 0.75,
				SLEEP: 0.75,
			});
			const { wattage, details } = withTypicalWattage({ IDLE: 5.5, IDLE_C: 3.1, STANDBY_Z: 1.3 }, profile);
			expect(wattage).toMatchObject({ IDLE_C: 3.1, STANDBY_Y: 3.1, STANDBY: 1.3, STANDBY_Z: 1.3 });
			expect(details.STANDBY_Y?.estimate_basis).toContain('adjusted to preserve state order');
			expect(details.STANDBY_Z).toBeUndefined();
		});

		test('a sparse window shows the same guesses as estimate mode, only for states it saw', () => {
			const states = Object.keys(profile.ratios) as RawPowerState[];
			const complete = withTypicalWattage(null, profile).wattage!;
			for (let bits = 1; bits < 1 << states.length; bits++) {
				const seen = states.filter((_, i) => (bits >> i) & 1);
				const levels = withGuesses(
					[],
					seen.map(s => row(s)),
					profile,
				);
				expect(levels).toHaveLength(seen.length);
				for (const state of seen) expect(at(levels, state)?.guess).toBe(complete[state]);
			}
		});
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

test('watt estimates cover only the levels a model has no published figure for', () => {
	const model = 'WDC WD80EFAX-68KNBN0';
	const out = wattEstimates([model, null]);
	expect(Object.keys(out[model]!).sort()).toEqual(['IDLE_A', 'IDLE_B', 'IDLE_C', 'STANDBY_Y', 'STANDBY_Z']);
	expect(out[model]!.IDLE_B!.watts).toBeLessThan(5.3);
	expect(out[model]!.IDLE_B!.basis).toContain('profiles');
	// A drive that reports no model still gets the global figures.
	expect(out['']!.ACTIVE!.watts).toBeGreaterThan(out['']!.STANDBY!.watts);
});
