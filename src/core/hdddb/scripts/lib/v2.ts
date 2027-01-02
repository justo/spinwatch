import { isDeepStrictEqual } from 'node:util';
import type { DriveSpec, DriveVariant } from '@spinwatch/shared';
import type { Sources } from './load';
import { type FamilyMatch, mergeFamilies, type Overlay } from './merge';
import { inputsFor } from './research-coverage';
import { assert, type Doc, escapeRegex, type Model, type Spelling } from './v2-schema';

type Member = { model: Model; spelling: Spelling };
type Entry = ReturnType<typeof mergeFamilies>[number];

const familiesOf = (doc: Doc) => [...new Set([...doc.models.values()].map(model => model.family))];

const membersOf = (doc: Doc, family: string): Member[] =>
	[...doc.models.values()]
		.filter(model => model.family === family)
		.flatMap(model => model.spellings.map(spelling => ({ model, spelling })));

const byText = (a: Member, b: Member) => (a.spelling.text < b.spelling.text ? -1 : 1);

function groupBy<T>(items: T[], key: (item: T) => string): T[][] {
	const groups = new Map<string, T[]>();
	for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
	return [...groups.values()];
}

// Only a fact-free, family-wide fallback may stay in the curated file for a family v2 owns.
export function assertSoleAuthority(doc: Doc, overlays: Overlay[], curated: Record<string, unknown>): void {
	const { additional_models, exclude_2_5_inch } = curated as {
		additional_models?: Record<string, unknown>;
		exclude_2_5_inch?: { models?: Record<string, unknown> };
	};
	for (const family of familiesOf(doc)) {
		assert(!Object.hasOwn(additional_models ?? {}, family), `${family}: list added models in hdddb.v2.yaml only`);
		assert(
			!Object.hasOwn(exclude_2_5_inch?.models ?? {}, family),
			`${family}: families with 2.5-inch exclusions cannot use hdddb.v2.yaml yet`,
		);
		for (const { name_match, model_match, power_mgmt = 'unknown', states, variants } of overlays)
			if (new RegExp(name_match, 'i').test(family))
				assert(
					model_match === undefined && power_mgmt === 'unknown' && !states && !variants,
					`${family}: curated overlay ${model_match ?? name_match} has facts that belong in hdddb.v2.yaml`,
				);
	}
}

// Names no family row matches yet, sorted because the tier fingerprint hashes their order.
export function addedNames(doc: Doc, upstream: FamilyMatch[], matches: FamilyMatch[]): Record<string, string[]> {
	const added: Record<string, string[]> = {};
	const all = [...matches, ...upstream];
	for (const family of familiesOf(doc)) {
		const rows = all.filter(row => row.name === family).map(row => new RegExp(row.match, 'i'));
		const names: string[] = [];
		assert(rows.length > 0, `hdddb.v2.yaml: no upstream family or matches rule is named '${family}'`);
		for (const { model, spelling } of membersOf(doc, family)) {
			if (spelling.samples.every(sample => rows.some(re => re.test(sample)))) continue;
			assert(!spelling.tail, `models.${model.id}: '${spelling.text}' needs a matches rule to reach ${family}`);
			const owner = all.find(row => new RegExp(row.match, 'i').test(spelling.text));
			assert(!owner, `models.${model.id}: '${spelling.text}' already belongs to ${owner?.name}`);
			names.push(spelling.text);
		}
		if (names.length) added[family] = names.sort();
	}
	return added;
}

// A shared tail stays outside the group so the coverage enumerator can still read the expression.
function alternatives(members: Member[]): string {
	const [first, ...rest] = [...members].sort(byText).map(member => member.spelling);
	if (!rest.length) return first!.stem + first!.tail;
	if (rest.every(spelling => spelling.tail === first!.tail))
		return `(?:${[first!, ...rest].map(spelling => spelling.stem).join('|')})${first!.tail}`;
	return `(?:${[first!, ...rest].map(spelling => spelling.stem + spelling.tail).join('|')})`;
}

// 'tiers' splits entries only where the state-to-tier map differs, which is all the fingerprint covers.
export function lower(doc: Doc, detail: 'facts' | 'tiers'): Overlay[] {
	const head = ({ states: id, power_mgmt, tip, notes }: Model) => {
		const states = Object.entries(id ? doc.stateMaps.get(id)! : {}).sort(([a], [b]) => (a < b ? -1 : 1));
		if (detail === 'tiers') return JSON.stringify(states.map(([state, { tier }]) => [state, tier]));
		return JSON.stringify([power_mgmt, tip ?? null, notes ?? null, states]);
	};
	const variantFor = (members: Member[]): DriveVariant[] => {
		const { rpm, rpm_source, watts } = members[0]!.model;
		if (rpm === undefined && watts === undefined) return [];
		const table = watts === undefined ? undefined : doc.powerTables.get(watts)!;
		const source = table?.source ?? rpm_source;
		return [
			{
				match: `^${alternatives(members)}$`,
				...(rpm !== undefined && { rpm }),
				...(source && { source }),
				...(table && { wattage: table.watts }),
			},
		];
	};
	return familiesOf(doc).flatMap(family =>
		groupBy(membersOf(doc, family).sort(byText), ({ model }) => head(model)).map((members): Overlay => {
			const { power_mgmt, states, tip, notes } = members[0]!.model;
			const parts = groupBy(members, ({ model }) => JSON.stringify([model.rpm, model.rpm_source, model.watts]));
			const variants = parts.flatMap(variantFor);
			return {
				name_match: `^${escapeRegex(family)}$`,
				model_match: alternatives(members),
				power_mgmt,
				...(states && { states: doc.stateMaps.get(states)! }),
				...(tip && { tip }),
				...(notes && { notes }),
				...(variants.length > 0 && { variants }),
			};
		}),
	);
}

// Kept apart from routing, so splitting an entry never changes the typical-power estimate.
function powerSamples(entries: Entry[], v2: Sources['v2']): Pick<DriveVariant, 'wattage'>[] {
	const curated = entries.filter(({ overlay }) => !overlay || !v2.overlays.includes(overlay));
	// A migrated table can have at most one copy per old variant. Reject typos before expanding the weights.
	const variantCount = entries.reduce((n, { spec }) => n + (spec.variants?.length ?? 0), 0);
	for (const [id, { samples }] of v2.doc.powerTables)
		assert(samples <= variantCount, `power_tables.${id}.samples: exceeds the entire database's variant count`);
	return [
		...curated.flatMap(({ spec }) => spec.variants ?? []).flatMap(({ wattage }) => (wattage ? [{ wattage }] : [])),
		...[...v2.doc.powerTables]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.flatMap(([, { watts, samples }]) => Array.from({ length: samples }, () => ({ wattage: watts }))),
	];
}

function enumerate(match: string): string[] | null {
	try {
		return inputsFor(match).map(({ input }) => input);
	} catch {
		return null;
	}
}

// Every v2 model must resolve to its own record.
function verify({ upstream, matches, v2: { doc } }: Sources, entries: Entry[], tierEntries: DriveSpec[]): void {
	const finder = (specs: DriveSpec[]) => {
		const compiled = specs.map(spec => ({ spec, re: new RegExp(spec.match, 'i') }));
		return (device: string) => compiled.find(({ re }) => re.test(device))?.spec;
	};
	const find = finder(entries.map(({ spec }) => spec));
	const findTiers = finder(tierEntries);
	const tiers = (spec?: DriveSpec) =>
		Object.fromEntries(Object.entries(spec?.states ?? {}).map(([state, entry]) => [state, entry?.tier]));

	for (const model of doc.models.values()) {
		const table = model.watts === undefined ? undefined : doc.powerTables.get(model.watts)!;
		const states = model.states === undefined ? undefined : doc.stateMaps.get(model.states)!;
		const { family, power_mgmt, tip, notes, rpm } = model;
		const want = [family, power_mgmt, states, tip, notes, rpm, table?.watts, table?.source ?? model.rpm_source];
		for (const sample of model.spellings.flatMap(({ samples }) => samples)) {
			const spec = find(sample);
			const variant = spec?.variants?.find(({ match }) => new RegExp(match, 'i').test(sample));
			const got = [
				spec?.name,
				spec?.power_mgmt,
				spec?.states,
				spec?.tip,
				spec?.notes,
				variant?.rpm,
				variant?.wattage,
				variant?.source,
			];
			assert(
				isDeepStrictEqual(got, want),
				`models.${model.id}: '${sample}' resolves to ${spec?.name ?? 'the generic entry'}, not its own record`,
			);
			assert(
				isDeepStrictEqual(tiers(spec), tiers(findTiers(sample))),
				`models.${model.id}: tier fingerprint misses it`,
			);
		}
	}
	// Samples cannot stand in for a whole tail, so also try every part number other families spell out.
	const open = [...doc.models.values()].flatMap(model =>
		model.spellings.filter(({ tail }) => tail).map(({ re }) => ({ model, re })),
	);
	for (const input of open.length ? [...matches, ...upstream].flatMap(row => enumerate(row.match) ?? []) : [])
		for (const { model } of open.filter(({ re }) => re.test(input)))
			assert(find(input)?.name === model.family, `models.${model.id}: ${find(input)?.name} already answers '${input}'`);
}

// tierEntries are split only where tiers differ, so a note or power_mgmt edit never triggers a re-derive.
export function compileV2(sources: Sources, entries: Entry[]) {
	const { upstream, overlays, matches, v2 } = sources;
	const curated = overlays.filter(overlay => !v2.overlays.includes(overlay));
	const tierEntries = mergeFamilies(upstream, [...v2.tierOverlays, ...curated], matches).map(({ spec }) => spec);
	verify(sources, entries, tierEntries);
	return { tierEntries, samples: powerSamples(entries, v2) };
}
