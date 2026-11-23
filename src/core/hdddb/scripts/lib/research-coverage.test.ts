import { expect, test } from 'bun:test';
import { matchSpec, resolveVariant } from '../../src';
import { loadSources } from './load';
import { countResearchCoverage, type Overlay, unreachableOverlays } from './research-coverage';

const watts = { IDLE: 4, STANDBY: 0.5 };
const ownStates = {
	ACTIVE: { tier: 'spinning' },
	IDLE: { tier: 'spinning' },
	STANDBY: { tier: 'sleep' },
	SLEEP: { tier: 'sleep' },
} as const;

test('coverage respects upstream ordering, exact scopes and deduplicated family names', () => {
	const upstream = [
		{ name: 'Legacy', match: 'WDC WD1AA' },
		{ name: 'Desktop', match: 'WDC WD[12]AA-.+' },
		{ name: 'Desktop', match: 'WDC WD3AA-.+' },
	];
	const overlays: Overlay[] = [
		{
			name_match: '^Desktop$',
			model_match: 'WDC WD[1234]AA-.+',
			variants: [{ match: '^WDC WD[1234]AA-.+$', rpm: 7200 }],
		},
	];
	const report = countResearchCoverage(upstream, overlays);
	expect(report.models.map(model => model.model)).toEqual(['WD2AA', 'WD3AA']);
	expect(report.families).toMatchObject({ total: 2, withData: 1 });
	expect(report.diagnostics.unreachable).toEqual(['WDC WD1AA-example', 'WDC WD4AA-example']);
	const corrected = countResearchCoverage(upstream, overlays, [{ name: 'Desktop', match: '^WDC WD[14]AA-.+$' }]);
	expect(corrected.models.map(model => model.model)).toEqual(['WD1AA', 'WD2AA', 'WD3AA', 'WD4AA']);
	expect(corrected.diagnostics.unreachable).toEqual([]);
	expect(corrected.families.total).toBe(2);
});

test('equivalent vendor, packaging and firmware aliases count once while security codes remain distinct', () => {
	const report = countResearchCoverage(
		[{ name: 'Desktop', match: '.*' }],
		[
			{
				name_match: '^Desktop$',
				power_mgmt: 'epc',
				states: ownStates,
				variants: [
					{ match: '^(TOSHIBA )?HDWE160(UZSVA|[EX]ZSTA)?$', rpm: 7200, wattage: watts },
					{ match: '^ST1000NM00[12]A-3Y.103$', rpm: 7200, wattage: watts },
					{ match: '^X-103$', rpm: 7200 },
				],
			},
		],
	);
	expect(report.models.map(model => model.model)).toEqual(['HDWE160', 'ST1000NM001A', 'ST1000NM002A', 'X-103']);
	expect(report.individual).toEqual({ total: 4, complete: 3, partial: 1 });
	expect(report.models[1]?.example).toBe('ST1000NM001A-3YX103');
});

test('unsupported patterns are explicit and completely unreachable groups do not inflate the tally', () => {
	const report = countResearchCoverage(
		[{ name: 'Desktop', match: 'LIVE' }],
		[
			{
				name_match: '^Desktop$',
				variants: [
					{ match: '^LIVE[0-9]+$', rpm: 7200 },
					{ match: '^DEAD$', rpm: 7200 },
				],
			},
		],
	);
	expect(report.groups.total).toBe(0);
	expect(report.diagnostics.unsupportedPatterns[0]?.pattern).toBe('^LIVE[0-9]+$');
	expect(report.diagnostics.unreachable).toEqual(['DEAD']);
});

test('a broad earlier overlay and earlier variants can shadow later profiles', () => {
	const report = countResearchCoverage(
		[{ name: 'Desktop', match: 'DRIVE[12]' }],
		[
			{
				name_match: '^Desktop$',
				variants: [
					{ match: '^DRIVE1$', rpm: 5400 },
					{ match: '^DRIVE[12]$', rpm: 7200 },
				],
			},
			{ name_match: '^Desktop$', model_match: 'DRIVE2', variants: [{ match: '^DRIVE2$', rpm: 5400 }] },
		],
	);
	expect(report.models.map(model => [model.model, model.rpm])).toEqual([
		['DRIVE1', 5400],
		['DRIVE2', 7200],
	]);
	expect(report.diagnostics.shadowed).toEqual(['DRIVE1', 'DRIVE2']);
});

test('notes/source tags alone do not count, and missing capability or state evidence keeps a profile partial', () => {
	const report = countResearchCoverage(
		[{ name: 'Desktop', match: '.*' }],
		[
			{
				name_match: '^Desktop$',
				variants: [
					{ match: '^NOTE$', source: 'datasheet' },
					{ match: '^PARTIAL$', rpm: 7200, wattage: watts },
				],
			},
		],
	);
	expect(report.individual).toEqual({ total: 1, complete: 0, partial: 1 });
});

test('contradictory packaging aliases fail instead of silently choosing a power table', () => {
	expect(() =>
		countResearchCoverage(
			[{ name: 'Desktop', match: '.*' }],
			[
				{
					name_match: '^Desktop$',
					variants: [
						{ match: '^HDWE160$', rpm: 7200 },
						{ match: '^HDWE160XZSTA$', rpm: 5400 },
					],
				},
			],
		),
	).toThrow('Conflicting data for aliases of HDWE160');
});

test('finite optional groups, escaped punctuation and literal characters are enumerated; unbounded expressions are reported', () => {
	const report = countResearchCoverage(
		[{ name: 'Desktop', match: '.*' }],
		[
			{
				name_match: '^Desktop$',
				variants: [
					{ match: '^X(?:[12]|3)?\\+Y$', rpm: 7200 },
					{ match: '^INVALID.*$', rpm: 7200 },
					{ match: '^DIGIT\\d$', rpm: 7200 },
					{ match: '^TOO[0-9][0-9][0-9][0-9][0-9]$', rpm: 7200 },
				],
			},
		],
	);
	expect(report.models.map(model => model.model)).toEqual(['X+Y', 'X1+Y', 'X2+Y', 'X3+Y']);
	expect(report.diagnostics.unsupportedPatterns).toHaveLength(3);
});

test('all counted inputs agree with the compiled runtime lookup', () => {
	const { upstream, overlays, matches } = loadSources();
	const report = countResearchCoverage(upstream, overlays, matches);
	expect(report.diagnostics.unsupportedPatterns).toEqual([]);
	expect(report.diagnostics.shadowed).toEqual([]);
	expect(report.families.rows).toContainEqual({ name: 'Synology Plus', models: 4, complete: 0, partial: 4 });
	for (const model of report.models) {
		const spec = matchSpec(model.example);
		const variant = resolveVariant(model.example, spec);
		expect(spec.name).toBe(model.family);
		expect(variant?.match).toBe(model.variant);
		expect(variant?.rpm ?? null).toBe(model.rpm);
		expect(variant?.wattage ?? null).toEqual(model.wattage);
	}
});

test('scoped overlays disjoint from their family or fully shadowed are unreachable', () => {
	const upstream = [{ name: 'Desktop', match: '^DRIVE[12]-.+$' }];
	const reached = unreachableOverlays(upstream, [{ name_match: '^Desktop$', model_match: 'DRIVE1-.+' }]);
	expect(reached).toEqual([]);
	const disjoint = unreachableOverlays(upstream, [{ name_match: '^Desktop$', model_match: 'DRIVE3-.+' }]);
	expect(disjoint.map(hit => hit.reason)).toEqual(['no sampled model selects it']);
	const shadowed = unreachableOverlays(upstream, [
		{ name_match: '^Desktop$', model_match: 'DRIVE[12]-.+' },
		{ name_match: '^Desktop$', model_match: 'DRIVE2-.+' },
	]);
	expect(shadowed.map(hit => hit.index)).toEqual([1]);
	const unsampled = unreachableOverlays(upstream, [{ name_match: '^Desktop$', model_match: 'DRIVE\\d-.+' }]);
	expect(unsampled.map(hit => hit.reason)).toEqual(['model_match cannot be sampled']);
});

test('every scoped overlay in the curated data is reachable', () => {
	const { upstream, overlays, matches } = loadSources();
	expect(unreachableOverlays(upstream, overlays, matches).map(hit => hit.overlay.name_match)).toEqual([]);
});
