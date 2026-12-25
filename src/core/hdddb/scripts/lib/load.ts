import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import type { FamilyMatch, LocalMatch, Overlay } from './merge';
import { addedNames, assertSoleAuthority, lower } from './v2';
import { type Doc, parseDoc } from './v2-schema';

const ROOT = resolve(import.meta.dir, '../..');
export const UPSTREAM_PATH = resolve(ROOT, 'data/hdddb.upstream.yaml');
export const CURATED_PATH = resolve(ROOT, 'data/hdddb.curated.yaml');
export const V2_PATH = resolve(ROOT, 'data/hdddb.v2.yaml');

export type Sources = {
	upstream: FamilyMatch[];
	overlays: Overlay[];
	matches: LocalMatch[];
	generic: Record<string, unknown>;
	// The v2 records, the overlays they became, and a copy of those split only where tiers differ.
	v2: { doc: Doc; overlays: Overlay[]; tierOverlays: Overlay[] };
};

function assert(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function assertRegex(pattern: unknown, ctx: string): asserts pattern is string {
	assert(typeof pattern === 'string', `${ctx} must be a string`);
	try {
		new RegExp(pattern, 'i');
	} catch {
		throw new Error(`${ctx} is not a valid regex: ${pattern}`);
	}
}

function familyMatches(value: unknown, ctx: string): FamilyMatch[] {
	assert(Array.isArray(value), `${ctx} must be an array`);
	for (const [i, entry] of value.entries()) {
		assert(isObject(entry) && typeof entry.name === 'string', `${ctx}[${i}]: missing name`);
		assertRegex(entry.match, `${ctx}[${i}].match`);
	}
	return value as FamilyMatch[];
}

// Extending a family in place keeps both its precedence and its weight in typical power estimates.
export function extendFamilies(upstream: FamilyMatch[], additions: unknown, local: FamilyMatch[] = []): FamilyMatch[] {
	if (additions === undefined) return upstream;
	assert(isObject(additions), 'additional_models must be a mapping');
	const result = [...upstream];
	const existing = [...local, ...upstream].map(entry => new RegExp(entry.match, 'i'));
	const seen = new Set<string>();
	for (const [name, models] of Object.entries(additions)) {
		const ctx = `additional_models[${name}]`;
		const families = upstream.filter(entry => entry.name === name);
		assert(families.length === 1, `${ctx} must name exactly one upstream family`);
		assert(Array.isArray(models) && models.length > 0, `${ctx} must list model strings`);
		const family = families[0]!;
		const literals = models.map(model => {
			assert(typeof model === 'string' && model.length > 0 && model.trim() === model, `${ctx} invalid model`);
			assert(!seen.has(model.toUpperCase()), `${ctx} duplicate model ${model}`);
			seen.add(model.toUpperCase());
			assert(!existing.some(re => re.test(model)), `${ctx} already matched: ${model}`);
			return model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		});
		result[upstream.indexOf(family)] = { name, match: `(?:${family.match})|^(?:${literals.join('|')})$` };
	}
	return result;
}

function filter25Inch<T extends FamilyMatch>(entries: T[], exclusions: unknown): T[] {
	const ctx = 'hdddb.curated.yaml exclude_2_5_inch';
	assert(isObject(exclusions), `${ctx} must be a mapping`);
	assert(Array.isArray(exclusions.families), `${ctx}.families must be an array`);
	const families = exclusions.families.map((pattern, i) => {
		assertRegex(pattern, `${ctx}.families[${i}]`);
		return new RegExp(pattern, 'i');
	});
	const models = exclusions.models;
	assert(isObject(models), `${ctx}.models must be a mapping`);
	for (const [name, pattern] of Object.entries(models)) assertRegex(pattern, `${ctx}.models[${name}]`);

	return entries.flatMap(entry => {
		if (families.some(re => re.test(entry.name))) return [];
		const excluded = models[entry.name];
		if (typeof excluded !== 'string') return [entry];
		// Preserve the upstream expression's substring matching for the remaining models.
		return [{ ...entry, match: `^(?![\\s\\S]*?(?:${excluded}))[\\s\\S]*?(?:${entry.match})[\\s\\S]*$` }];
	});
}

// Curated notes and state maps are shared through YAML anchors; the default
// alias budget (100) is a billion-laughs guard sized for untrusted input.
const readYaml = (yaml: string): unknown => parse(yaml, { maxAliasCount: -1 });

export function loadSources(yaml: { curated?: string; v2?: string } = {}): Sources {
	const upstream = familyMatches(readYaml(readFileSync(UPSTREAM_PATH, 'utf8')), 'hdddb.upstream.yaml');
	assert(upstream.length > 0, 'hdddb.upstream.yaml must be a non-empty array');

	const curated = readYaml(yaml.curated ?? readFileSync(CURATED_PATH, 'utf8'));
	assert(isObject(curated), 'hdddb.curated.yaml must be a mapping');
	assert(isObject(curated.generic), 'hdddb.curated.yaml: missing generic entry');
	const matches = familyMatches(curated.matches ?? [], 'hdddb.curated.yaml matches');
	const overlays = curated.overlays ?? [];
	assert(Array.isArray(overlays), 'hdddb.curated.yaml: overlays must be an array');
	for (const [i, overlay] of overlays.entries()) {
		assert(isObject(overlay), `overlay[${i}] must be a mapping`);
		assertRegex(overlay.name_match, `overlay[${i}].name_match`);
		if (overlay.model_match !== undefined) assertRegex(overlay.model_match, `overlay[${i}].model_match`);
	}
	const doc = parseDoc(yaml.v2 ?? readFileSync(V2_PATH, 'utf8'));
	assert(
		curated.additional_models === undefined || isObject(curated.additional_models),
		'additional_models must be a mapping',
	);
	assertSoleAuthority(doc, overlays, curated);
	const additions = { ...(curated.additional_models ?? {}), ...addedNames(doc, upstream, matches) };
	const v2 = { doc, overlays: lower(doc, 'facts'), tierOverlays: lower(doc, 'tiers') };
	return {
		upstream: filter25Inch(extendFamilies(upstream, additions, matches), curated.exclude_2_5_inch),
		overlays: [...v2.overlays, ...overlays],
		matches: filter25Inch(matches, curated.exclude_2_5_inch),
		generic: curated.generic,
		v2,
	};
}
