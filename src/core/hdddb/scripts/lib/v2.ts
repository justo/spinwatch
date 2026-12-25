import { isDeepStrictEqual } from 'node:util';
import type { DriveSpec, DriveVariant } from '@spinwatch/shared';
import type { Sources } from './load';
import { type FamilyMatch, mergeFamilies, type Overlay } from './merge';
import { inputsFor } from './research-coverage';
import { assert, type Doc, escapeRegex, findModel, type Model, type Spelling, TAILS } from './v2-schema';

type Member = { model: Model; spelling: Spelling };
type Group = { scope: string; members: Member[] };
type Entry = ReturnType<typeof mergeFamilies>[number];

const familiesOf = (doc: Doc) => [...new Set([...doc.models.values()].map(model => model.family))];

const membersOf = (doc: Doc, family: string): Member[] =>
	[...doc.models.values()]
		.filter(model => model.family === family)
		.flatMap(model => model.spellings.map(spelling => ({ model, spelling })));

const byText = (a: Member, b: Member) => (a.spelling.text < b.spelling.text ? -1 : 1);

const scopeRegex = (scope: string) => new RegExp(`^(?:${scope})$`, 'i');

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

// Names no family row matches yet. The tier fingerprint hashes their order, so it never follows the document.
// By legacy scope, then descending text, is the order they had before the move.
export function addedNames(doc: Doc, upstream: FamilyMatch[], matches: FamilyMatch[]): Record<string, string[]> {
	const added: Record<string, string[]> = {};
	const all = [...matches, ...upstream];
	for (const family of familiesOf(doc)) {
		const rows = all.filter(row => row.name === family).map(row => new RegExp(row.match, 'i'));
		const scopes = (doc.legacyScopes.get(family) ?? []).map(scopeRegex);
		const rank = (name: string) => {
			const index = scopes.findIndex(re => re.test(name));
			return index < 0 ? scopes.length : index;
		};
		const names: string[] = [];
		assert(rows.length > 0, `hdddb.v2.yaml: no upstream family or matches rule is named '${family}'`);
		for (const { model, spelling } of membersOf(doc, family)) {
			if (spelling.samples.every(sample => rows.some(re => re.test(sample)))) continue;
			assert(!spelling.tail, `models.${model.id}: '${spelling.text}' needs a matches rule to reach ${family}`);
			const owner = all.find(row => new RegExp(row.match, 'i').test(spelling.text));
			assert(!owner, `models.${model.id}: '${spelling.text}' already belongs to ${owner?.name}`);
			names.push(spelling.text);
		}
		if (names.length) added[family] = names.sort((a, b) => rank(a) - rank(b) || (a < b ? 1 : -1));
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

// Within a legacy scope, the largest group that shares one entry keeps the text. Exceptions go first, by name.
function route(members: Member[], scopes: string[], head: (model: Model) => string): Group[] {
	const frozen = scopes.map(scope => ({ scope, re: scopeRegex(scope), members: [] as Member[] }));
	const added: Member[] = [];
	for (const member of members)
		(frozen.find(({ re }) => member.spelling.samples.every(sample => re.test(sample)))?.members ?? added).push(member);

	const groups = frozen.flatMap(({ scope, members: inside }): Group[] => {
		assert(inside.length > 0, `legacy_scopes: no model matches ${scope}`);
		const split = groupBy(inside.sort(byText), member => head(member.model));
		const main = split.reduce((most, part) => (part.length > most.length ? part : most));
		const exceptions = split.filter(part => part !== main);
		return [...exceptions.map(part => ({ scope: alternatives(part), members: part })), { scope, members: main }];
	});
	for (const part of groupBy(added.sort(byText), member => head(member.model))) {
		const host = groups.find(group => head(group.members[0]!.model) === head(part[0]!.model));
		if (host) {
			host.scope = `${host.scope}|${alternatives(part)}`;
			host.members.push(...part);
		} else groups.push({ scope: alternatives(part), members: part });
	}
	return groups;
}

// 'tiers' splits entries only where the state-to-tier map differs, which is all the fingerprint covers.
export function lower(doc: Doc, detail: 'facts' | 'tiers'): Overlay[] {
	const head = ({ states: id, power_mgmt, notes }: Model) => {
		const states = Object.entries(id ? doc.stateMaps.get(id)! : {}).sort(([a], [b]) => (a < b ? -1 : 1));
		if (detail === 'tiers') return JSON.stringify(states.map(([state, { tier }]) => [state, tier]));
		return JSON.stringify([power_mgmt, notes ?? null, states]);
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
		route(membersOf(doc, family), doc.legacyScopes.get(family) ?? [], head).map(({ scope, members }): Overlay => {
			const { power_mgmt, states, notes } = members[0]!.model;
			const parts = groupBy(members, ({ model }) => JSON.stringify([model.rpm, model.rpm_source, model.watts]));
			const variants = parts.flatMap(variantFor);
			return {
				name_match: `^${escapeRegex(family)}$`,
				model_match: scope,
				power_mgmt,
				...(states && { states: doc.stateMaps.get(states)! }),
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

// Top-level alternatives, or null when a bracket closes a group opened outside the text.
function splitAlternatives(text: string): string[] | null {
	const parts = [''];
	let depth = 0;
	for (const token of text.match(/\\.|\[(?:\\.|[^\]])*\]|[^]/g) ?? []) {
		if (token === '(') depth++;
		if (token === ')' && --depth < 0) return null;
		if (token === '|' && depth === 0) parts.push('');
		else parts[parts.length - 1] += token;
	}
	return parts;
}

// Split first, so a tail counts only for the branch it ends.
function branchesOf(scope: string): string[] {
	const parts = splitAlternatives(scope) ?? [];
	if (parts.length > 1) return parts.flatMap(branchesOf);
	const inner = /^\(\?:(.+)\)$/.exec(scope)?.[1];
	return inner && splitAlternatives(inner) ? branchesOf(inner) : [scope];
}

// The exact device strings a legacy scope accepts, and the part numbers it accepts with any suffix.
function readScope(scope: string): { exact: string[]; open: string[] } | null {
	const exact: string[] = [];
	const open: string[] = [];
	try {
		for (const branch of branchesOf(scope)) {
			const tail = Object.keys(TAILS).find(candidate => branch.endsWith(candidate)) ?? '';
			const ends = ['', '-'].filter(end => new RegExp(`^${tail}$`).test(end));
			for (const { input, base } of inputsFor(branch)) {
				if (!tail && input !== base) return null;
				exact.push(...ends.map(end => base + end));
				if (tail) open.push(base);
			}
		}
	} catch {
		return null;
	}
	return { exact, open };
}

// A sample suffix could be a listed name, so only an open pattern covers an open part number.
const coversTail = (doc: Doc, base: string) =>
	[...doc.models.values()].some(({ spellings }) =>
		spellings.some(({ stem, tail }) => tail && `${base}-`.toUpperCase().startsWith(`${stem}-`.toUpperCase())),
	);

// Every v2 model must resolve to its own record, and no legacy scope may reach an unlisted one.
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
		const { family, power_mgmt, notes, rpm } = model;
		const want = [family, power_mgmt, states, notes, rpm, table?.watts, table?.source ?? model.rpm_source];
		for (const sample of model.spellings.flatMap(({ samples }) => samples)) {
			const spec = find(sample);
			const variant = spec?.variants?.find(({ match }) => new RegExp(match, 'i').test(sample));
			const got = [
				spec?.name,
				spec?.power_mgmt,
				spec?.states,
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
	for (const [family, scopes] of doc.legacyScopes)
		for (const scope of scopes) {
			const accepted = readScope(scope);
			assert(accepted, `legacy_scopes: ${scope} cannot be enumerated, so its models cannot be checked`);
			const unlisted = [
				...accepted.exact.filter(name => find(name)?.name === family && !findModel(doc, name)),
				...accepted.open.filter(base => !coversTail(doc, base)).map(base => `${base}-.+`),
			];
			assert(!unlisted.length, `legacy_scopes: ${scope} accepts unlisted models: ${unlisted.join(', ')}`);
		}
}

// tierEntries are split only where tiers differ, so a note or power_mgmt edit never triggers a re-derive.
export function compileV2(sources: Sources, entries: Entry[]) {
	const { upstream, overlays, matches, v2 } = sources;
	const curated = overlays.filter(overlay => !v2.overlays.includes(overlay));
	const tierEntries = mergeFamilies(upstream, [...v2.tierOverlays, ...curated], matches).map(({ spec }) => spec);
	verify(sources, entries, tierEntries);
	return { tierEntries, samples: powerSamples(entries, v2) };
}
