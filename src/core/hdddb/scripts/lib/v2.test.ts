import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { POWER_DRAW_ORDER } from '@spinwatch/shared';
import { parse, stringify } from 'yaml';
import { tierFingerprint } from './fingerprint';
import { CURATED_PATH, loadSources, V2_PATH } from './load';
import { mergeFamilies } from './merge';
import { addedNames, compileV2 } from './v2';
import { parseDoc } from './v2-schema';

type Model = { names?: string[]; patterns?: string[]; [key: string]: unknown };
type RawDoc = {
	models: Record<string, Model>;
	state_maps: Record<string, Record<string, string | { tier: string; note?: string }>>;
	power_tables: Record<string, { samples?: number; watts: Record<string, number> }>;
	apm_policies: Record<string, { bands: { delay?: { at_min_s: number } }[] }>;
	legacy_scopes: Record<string, string[]>;
};
type RawCurated = {
	overlays: Record<string, unknown>[];
	matches: { name: string; match: string; local_family?: true }[];
	additional_models?: Record<string, string[]>;
	exclude_2_5_inch: { models: Record<string, string> };
};

function edited<T>(path: string, change: (raw: T) => void): string {
	const raw = parse(readFileSync(path, 'utf8'), { maxAliasCount: -1 }) as T;
	change(raw);
	return stringify(raw, { aliasDuplicateObjects: false });
}

function compile(v2: (raw: RawDoc) => void = () => {}, curated?: (raw: RawCurated) => void) {
	const sources = loadSources({ v2: edited(V2_PATH, v2), ...(curated && { curated: edited(CURATED_PATH, curated) }) });
	const entries = mergeFamilies(sources.upstream, sources.overlays, sources.matches);
	const { tierEntries, samples } = compileV2(sources, entries);
	const specs = entries.map(({ spec }) => spec);
	const find = (device: string) => {
		const spec = specs.find(({ match }) => new RegExp(match, 'i').test(device));
		return { spec, variant: spec?.variants?.find(({ match }) => new RegExp(match, 'i').test(device)) };
	};
	return { specs, samples, fingerprint: tierFingerprint(tierEntries, POWER_DRAW_ORDER), find };
}
const shipped = compile();
const HC310 = 'HGST HUS726T6TALE6L4';
const model = (raw: RawDoc) => raw.models.hus726t6tale6l4!;
const ownMap = (raw: RawDoc, entry: string | { tier: string; note: string }) => {
	raw.state_maps.own = { ...raw.state_maps['ultrastar-reduced-y']!, IDLE_B: entry };
	model(raw).states = 'own';
};

test.each<[string, (raw: RawDoc) => void]>([
	['note', raw => (model(raw).notes = 'Changed.')],
	['state note', raw => ownMap(raw, { tier: 'spinning', note: 'Changed.' })],
	['capability', raw => (model(raw).power_mgmt = 'apm')],
])('a %s edit on one model keeps samples and the tier fingerprint', (_what, change) => {
	const after = compile(change);
	expect(after.specs.length).toBeGreaterThan(shipped.specs.length);
	expect(after.find(HC310).spec).not.toEqual(shipped.find(HC310).spec);
	expect(after.find(HC310).variant?.wattage).toEqual(shipped.find(HC310).variant?.wattage);
	expect(after.samples).toEqual(shipped.samples);
	expect(after.fingerprint).toBe(shipped.fingerprint);
});

const reverse = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).reverse());
const reorder: Record<string, (raw: RawDoc) => void> = {
	models: raw => (raw.models = reverse(raw.models)),
	aliases: raw => {
		for (const { names } of Object.values(raw.models)) names?.reverse();
	},
	'power tables': raw => (raw.power_tables = reverse(raw.power_tables)),
	'state maps': raw => {
		raw.state_maps = reverse(raw.state_maps);
		for (const [id, map] of Object.entries(raw.state_maps)) raw.state_maps[id] = reverse(map);
	},
};
reorder.everything = raw => {
	for (const what of ['models', 'aliases', 'power tables', 'state maps']) reorder[what]!(raw);
};

test.each(Object.keys(reorder))('reordering %s changes no entry, sample or fingerprint', what => {
	const after = compile(reorder[what]);
	expect(after.fingerprint).toBe(shipped.fingerprint);
	expect(after.specs).toEqual(shipped.specs);
	expect(after.samples).toEqual(shipped.samples);
});

test('added names preserve legacy scope order and drop names upstream now supplies', () => {
	const doc = parseDoc(`
schema_version: 2
models:
  later: { names: [B1, B3, B2], family: Example }
  first: { names: [A1, A2], family: Example }
  extra: { names: [C1], family: Example }
legacy_scopes:
  Example: ['A[12]', 'B[123]']
`);
	const names = addedNames(doc, [{ name: 'Example', match: '^B2$' }], []);
	expect(names.Example).toEqual(['A2', 'A1', 'B3', 'B1', 'C1']);
});

test('a tier edit moves the fingerprint to the same value in any order', () => {
	const change = (raw: RawDoc) => ownMap(raw, 'low_power');
	const { fingerprint } = compile(change);
	expect(fingerprint).not.toBe(shipped.fingerprint);
	const reordered = compile(raw => {
		change(raw);
		reorder.everything!(raw);
	});
	expect(reordered.fingerprint).toBe(fingerprint);
});

test('a tier edit moves the fingerprint and no samples', () => {
	const after = compile(raw => ownMap(raw, 'low_power'));
	expect(after.find(HC310).spec?.states?.IDLE_B?.tier).toBe('low_power');
	expect(after.fingerprint).not.toBe(shipped.fingerprint);
	expect(after.samples).toEqual(shipped.samples);
});

test('APM timing is authoring data only and never changes how a reading is priced or tiered', () => {
	const after = compile(raw => (raw.apm_policies['hc310-sata']!.bands[0]!.delay!.at_min_s = 900));
	expect(after.specs).toEqual(shipped.specs);
	expect(after.fingerprint).toBe(shipped.fingerprint);
	expect(after.samples).toEqual(shipped.samples);
});

test('a watt edit keeps the table weight and the fingerprint', () => {
	const after = compile(raw => (raw.power_tables['hc310-6tb']!.watts.IDLE = 6.1));
	expect(after.fingerprint).toBe(shipped.fingerprint);
	expect(after.samples).toHaveLength(shipped.samples.length);
	expect(after.samples.filter(({ wattage }) => wattage?.IDLE === 6.1).length).toBe(
		shipped.samples.filter(({ wattage }) => wattage?.IDLE === 6.1).length + 2,
	);
});

test('a new alias reaches its record and adds no sample', () => {
	const alias = 'HGST  HUS726T6TALE6L4';
	const after = compile(raw => model(raw).names!.push(alias));
	expect(shipped.find(alias).spec).toBeUndefined();
	expect(after.find(alias).variant?.wattage).toEqual(shipped.find(HC310).variant?.wattage);
	expect(after.samples).toEqual(shipped.samples);
});

test('legacy scopes change routing text only', () => {
	const after = compile(raw => (raw.legacy_scopes = {}));
	expect(after.fingerprint).not.toBe(shipped.fingerprint);
	expect(after.samples).toEqual(shipped.samples);
	for (const device of [HC310, 'WDC  HUS728T8TALE6L0', 'WDC WUH721414ALE604', 'ST4000DX001-1CE168']) {
		const { match: _, ...facts } = after.find(device).variant!;
		const { match: __, ...was } = shipped.find(device).variant!;
		expect(facts).toEqual(was);
		expect(after.find(device).spec?.states).toEqual(shipped.find(device).spec?.states);
	}
});

test.each<[string, (raw: RawDoc) => void, ((raw: RawCurated) => void) | undefined, string]>([
	[
		'mistyped sample weight',
		raw => (raw.power_tables['hc310-6tb']!.samples = 999999999),
		undefined,
		'exceeds the entire database',
	],
	[
		'malformed list of curated additions',
		() => {},
		raw => Object.assign(raw, { additional_models: [] }),
		'additional_models must be a mapping',
	],
	[
		'scope that accepts unlisted models',
		raw => delete raw.models.hus726t6tale6l1,
		undefined,
		'accepts unlisted models',
	],
	[
		"name inside another model's tail",
		raw => model(raw).names!.push('ST4000DX001-1CE168'),
		undefined,
		'claim the same device string',
	],
	[
		'name a rule gives to another family',
		() => {},
		raw => raw.matches.unshift({ name: 'Other', match: '^HGST HUS726T6TALE6L0$', local_family: true }),
		"'HGST HUS726T6TALE6L0' already belongs to Other",
	],
	['unknown family', raw => (model(raw).family = 'Unknown'), undefined, "is named 'Unknown'"],
	[
		'tail its family cannot reach',
		raw => (raw.models.st2000dx001!.patterns = ['^ST2000DX001(?:-.+)?$']),
		undefined,
		'needs a matches rule',
	],
	[
		'curated overlay for a v2 family',
		() => {},
		raw => raw.overlays.unshift({ name_match: 'HC310', model_match: HC310, notes: 'Changed.' }),
		'belong in hdddb.v2.yaml',
	],
	[
		'curated addition for a v2 family',
		() => {},
		raw => (raw.additional_models = { 'HGST Ultrastar HC310/320': ['HGST HUS726T6TALE6L0'] }),
		'in hdddb.v2.yaml only',
	],
	[
		'2.5-inch exclusion inside a v2 family',
		() => {},
		raw => (raw.exclude_2_5_inch.models['Seagate Desktop SSHD'] = 'ST9'),
		'2.5-inch exclusions',
	],
	[
		'rule that takes one part number out of a tail',
		() => {},
		raw => raw.matches.unshift({ name: 'Other', match: '^ST1000DX001-1NS162$', local_family: true }),
		"Other already answers 'ST1000DX001-1NS162'",
	],
	[
		'dropped rule that keeps ST4000DX001 out of FireCuda',
		() => {},
		raw => (raw.matches = raw.matches.filter(({ name }) => name !== 'Seagate Desktop SSHD')),
		'not its own record',
	],
])('refuses a %s', (_what, v2, curated, message) => {
	expect(() => compile(v2, curated)).toThrow(message);
});

const SSHD = 'Seagate Desktop SSHD';
const rescope =
	(scope: string, change: (raw: RawDoc) => void = () => {}) =>
	(raw: RawDoc) => {
		raw.legacy_scopes[SSHD] = [scope];
		change(raw);
	};
const drop1tb = (raw: RawDoc) => {
	delete raw.models.st1000dx001;
	delete raw.power_tables['desktop-sshd-1tb'];
};

test.each([
	'(?:ST[12]000DX001-.+)|(?:ST4000DX001-.+)',
	'ST1000DX001-.+|(?:ST(2000|4000)DX001-.+)',
	'(?:(?:ST1000DX001-.+)|(?:ST[24]000DX001-.+))',
])('a legacy scope may end each branch in its own tail: %s', scope => {
	const after = compile(rescope(scope));
	expect(after.samples).toEqual(shipped.samples);
	for (const device of ['ST1000DX001-1NS162', 'ST2000DX001-1CM164', 'ST4000DX001-1CE168']) {
		expect(after.find(device).spec?.states).toEqual(shipped.find(device).spec?.states);
		expect(after.find(device).variant?.wattage).toEqual(shipped.find(device).variant?.wattage);
	}
});

test.each<[string, (raw: RawDoc) => void, string]>([
	[
		'an unlisted part number in one branch',
		rescope('(?:ST[12]000DX001-.+)|(?:ST4000DX001-.+)', drop1tb),
		'unlisted models: ST1000DX001-.+',
	],
	['a wildcard in the part number', rescope('ST.000DX001-.+', drop1tb), 'cannot be enumerated'],
	['a wildcard in one branch', rescope('(?:ST.000DX001-.+)|(?:ST4000DX001-.+)', drop1tb), 'cannot be enumerated'],
	['text after a nested tail', rescope('(?:(?:ST1000DX001-.+)2)|(?:ST[24]000DX001-.+)'), 'cannot be enumerated'],
	['a second tail', rescope('(?:ST1000DX001-.+-.+)|(?:ST[24]000DX001-.+)'), 'cannot be enumerated'],
	['a tail v2 patterns lack', rescope('(?:ST1000DX001-3..103)|(?:ST[24]000DX001-.+)'), 'cannot be enumerated'],
	['a branch with no tail', rescope('ST1000DX001-|ST[124]000DX001-.+'), 'unlisted models: ST1000DX001-'],
	['an empty suffix no pattern lists', rescope('ST[124]000DX001-.*'), 'unlisted models: ST1000DX001-'],
	[
		'an open tail covered only by an exact name',
		raw => {
			const { patterns: _, ...facts } = raw.models.st1000dx001!;
			raw.models.st1000dx001 = { ...facts, names: ['ST1000DX001-example'] };
		},
		'unlisted models: ST1000DX001-.+',
	],
])('a legacy scope refuses %s', (_what, change, message) => {
	expect(() => compile(change)).toThrow(message);
});
