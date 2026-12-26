// Measures the shipped catalog, so new vendor data can move it. Kept out of `bun test`:
//   bun test ./scripts/power-benchmark.check.ts
import { describe, expect, test } from 'bun:test';
import { comparableDrivePower, matchSpec, resolveVariant, typicalDrivePower } from '@spinwatch/hdddb';
import { POWER_DRAW_ORDER, type RawPowerState } from '@spinwatch/shared';
import { loadSources } from '../../hdddb/scripts/lib/load';
import { countResearchCoverage } from '../../hdddb/scripts/lib/research-coverage';
import { withTypicalWattage } from '../src/power/guess';
import {
	accuracy,
	Cohorts,
	compare,
	estimateWith,
	makerOf,
	modelsPerVariant,
	publishedTables,
	runBenchmark,
	sameMeasurement,
	withIdle,
} from './power-benchmark';

const tables = publishedTables();
const cohorts = new Cohorts(tables);
const ROUNDING = 0.0051; // estimates have two decimals, some published watts three
const SCENARIOS = ['unrecognised', 'family', 'single', 'pattern'] as const;

describe('holdout', () => {
	test('no copy of the measured table is left in its training data', () => {
		for (const table of tables) {
			for (const { spec } of table.entries) {
				for (const holdout of ['group', 'family', 'maker'] as const) {
					const training = cohorts.training(table, spec.name, holdout);
					expect(training.some(e => e.variant.wattage && sameMeasurement(e.variant.wattage, table.watts))).toBe(false);
					expect(training.some(e => table.entries.some(t => t.variant === e.variant))).toBe(false);
					if (holdout === 'family') expect(training.some(e => e.spec.name === spec.name)).toBe(false);
					if (holdout === 'maker') {
						expect(training.some(e => makerOf(e.spec.name) === makerOf(spec.name))).toBe(false);
					}
				}
			}
		}
	});

	test('with nothing held out the cohorts are the ones the app uses', () => {
		const { upstream, overlays, matches } = loadSources();
		const byVariant = new Map(tables.flatMap(t => t.entries.map(entry => [entry.variant, { t, entry }] as const)));
		let checked = 0;
		for (const { example } of countResearchCoverage(upstream, overlays, matches).models) {
			const hit = byVariant.get(resolveVariant(example, matchSpec(example))!);
			if (!hit) continue;
			const { familyName: _, ...shipped } = comparableDrivePower(example);
			const cohort = cohorts.for(hit.t, hit.entry, 'none');
			expect(cohort.comparable).toEqual(shipped);
			expect(cohort.global).toEqual(typicalDrivePower());
			const known = withIdle(hit.t.watts);
			expect(estimateWith({ bound: 'clamp' }, known, cohort, hit.entry.spec)).toEqual(
				withTypicalWattage(known, shipped).wattage ?? {},
			);
			checked++;
		}
		expect(checked).toBeGreaterThan(500);
	});
});

describe.each(['group', 'maker'] as const)('accuracy with the %s held out', holdout => {
	const cells = runBenchmark(holdout, ['shipping', 'midpoint']);

	test.each(SCENARIOS)('%s: clamping to a neighbour beats the midpoint', scenario => {
		const sub = cells.filter(c => c.scenario === scenario);
		expect(compare(sub, 'midpoint', 'shipping', 500).high).toBeLessThan(0);
		expect(accuracy(sub, 'shipping').coverage).toBe(accuracy(sub, 'midpoint').coverage);
	});

	test('no state gets noticeably less accurate in the gaps real tables have', () => {
		for (const state of POWER_DRAW_ORDER) {
			const sub = cells.filter(c => c.scenario === 'pattern' && c.state === state);
			if (accuracy(sub, 'shipping').coverage === 0) continue;
			expect(accuracy(sub, 'shipping').mae).toBeLessThan(accuracy(sub, 'midpoint').mae + 0.02);
		}
	});
});

test('Standby Y stays unestimated when no other maker publishes it', () => {
	const cells = runBenchmark('maker', ['shipping']).filter(c => c.state === 'STANDBY_Y');
	expect(cells.length).toBeGreaterThan(0);
	expect(cells.every(c => c.estimates.shipping === undefined)).toBe(true);
});

test('estimates keep published watts and never cross a neighbouring state', () => {
	for (const table of tables) {
		for (const entry of table.entries) {
			const known = withIdle(table.watts);
			const { wattage, details } = withTypicalWattage(known, cohorts.for(table, entry, 'none').comparable);
			expect(wattage).toMatchObject(known);
			for (const state of Object.keys(details) as RawPowerState[]) {
				expect(known[state]).toBeUndefined();
				const i = POWER_DRAW_ORDER.indexOf(state);
				const above = POWER_DRAW_ORDER.slice(0, i).findLast(s => wattage![s] !== undefined);
				const below = POWER_DRAW_ORDER.slice(i + 1).find(s => wattage![s] !== undefined);
				if (above) expect(wattage![state]!).toBeLessThanOrEqual(wattage![above]! + ROUNDING);
				if (below) expect(wattage![state]!).toBeGreaterThanOrEqual(wattage![below]! - ROUNDING);
			}
		}
	}
});

test('model weights count every researched model with watts once', () => {
	const { upstream, overlays, matches } = loadSources();
	const priced = countResearchCoverage(upstream, overlays, matches).models.filter(
		m => Object.keys(m.wattage ?? {}).length > 0,
	);
	const counts = modelsPerVariant();
	const counted = tables.flatMap(t => t.entries).reduce((n, e) => n + (counts.get(e.variant) ?? 0), 0);
	expect(counted).toBe(priced.length);
	const cells = runBenchmark('group', ['shipping'], { models: counts });
	const active = cells.filter(c => c.scenario === 'unrecognised' && c.state === 'ACTIVE');
	expect(active.reduce((n, c) => n + c.weight, 0)).toBe(priced.filter(m => m.wattage?.ACTIVE !== undefined).length);
});
