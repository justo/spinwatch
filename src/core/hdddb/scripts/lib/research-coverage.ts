import { isDeepStrictEqual } from 'node:util';
import type { DriveVariant } from '@spinwatch/shared';

import { type FamilyMatch, type LocalMatch, mergeFamilies, type Overlay } from './merge';

export type { Overlay } from './merge';

type Group = { overlay: Overlay; variant: DriveVariant };
type Model = {
	model: string;
	family: string;
	complete: boolean;
	example: string;
	variant: string;
	rpm: number | null;
	wattage: NonNullable<DriveVariant['wattage']> | null;
};

const CORE_STATES = ['ACTIVE', 'IDLE', 'STANDBY', 'SLEEP'] as const;
const knownPower = (overlay: Overlay) => ['apm', 'epc', 'both'].includes(overlay.power_mgmt ?? '');
const hasRpm = (variant: DriveVariant) => Number.isFinite(variant.rpm) && (variant.rpm ?? 0) > 0;
const hasWatts = (variant: DriveVariant, state: 'IDLE' | 'STANDBY') => Number.isFinite(variant.wattage?.[state]);
const hasData = ({ overlay, variant }: Group) =>
	hasRpm(variant) ||
	Object.values(variant.wattage ?? {}).some(Number.isFinite) ||
	Object.keys(overlay.states ?? {}).length > 0 ||
	knownPower(overlay);
const complete = ({ overlay, variant }: Group) =>
	hasRpm(variant) &&
	knownPower(overlay) &&
	hasWatts(variant, 'IDLE') &&
	hasWatts(variant, 'STANDBY') &&
	CORE_STATES.every(state => overlay.states?.[state]);

// This deliberately supports only the finite syntax used by curated model
// identifiers: literals, alternatives, character ranges and optional groups.
// Unsupported regexes are reported, never silently treated as zero models.
// `wildcards` samples `.`, `.+` and `.*` as one character, for reachability probes only.
function expandFinite(pattern: string, wildcards = false): string[] {
	let position = 0;
	function bounded(values: string[]): string[] {
		if (values.length > 10000) throw Error('Expansion exceeds 10,000 identifiers');
		return values;
	}
	function alternatives(): string[] {
		let values = sequence();
		while (pattern[position] === '|') {
			position++;
			values = bounded([...values, ...sequence()]);
		}
		return values;
	}
	function sequence(): string[] {
		let values = [''];
		while (position < pattern.length && !['|', ')'].includes(pattern[position]!)) {
			const token = pattern[position++]!;
			let choices: string[];
			if (token === '(') {
				if (pattern.slice(position, position + 2) === '?:') position += 2;
				choices = alternatives();
				if (pattern[position++] !== ')') throw Error('Unclosed group');
			} else if (token === '[') {
				choices = [];
				while (position < pattern.length && pattern[position] !== ']') {
					const first = pattern[position++]!;
					if ('^\\['.includes(first)) throw Error('Unsupported character class');
					if (pattern[position] === '-' && pattern[position + 1] !== ']') {
						position++;
						const last = pattern[position++];
						if (!last || first > last) throw Error('Invalid character range');
						for (let code = first.charCodeAt(0); code <= last.charCodeAt(0); code++) {
							choices.push(String.fromCharCode(code));
						}
					} else choices.push(first);
				}
				if (pattern[position++] !== ']' || !choices.length) throw Error('Invalid character class');
			} else if (token === '\\') {
				const literal = pattern[position++];
				if (!literal || /[A-Za-z0-9]/.test(literal)) throw Error('Unsupported escape');
				choices = [literal];
			} else if (wildcards && token === '.') {
				if ('+*'.includes(pattern[position] ?? '')) position++;
				choices = ['0'];
			} else {
				if ('.*+?{}^$'.includes(token)) throw Error(`Unsupported token ${token}`);
				choices = [token];
			}
			if (pattern[position] === '?') {
				position++;
				choices = ['', ...choices];
			}
			if (values.length * choices.length > 10000) throw Error('Expansion exceeds 10,000 identifiers');
			values = values.flatMap(left => choices.map(right => left + right));
		}
		return values;
	}
	const values = alternatives();
	if (position !== pattern.length) throw Error('Unparsed pattern');
	return [...new Set(values)];
}

// Part/firmware tails are not additional base models. Keep a representative
// tail so the candidate must still pass the real upstream/overlay intersection.
const PART_TAILS = [
	['(?:-.+)?', '-example'],
	['(?:-.*)?', '-example'],
	['-.+', '-example'],
	['-.*', '-example'],
	['-...103', '-XXX103'],
	['-3..103', '-3XX103'],
	['-3..133', '-3XX133'],
	['-3Y.103', '-3YX103'],
	['[A-Z0-9]{8}LEN', 'EXAMPLE1LEN'],
] as const;

export function inputsFor(pattern: string): { input: string; base: string }[] {
	let body = pattern.replace(/^\^/, '').replace(/\$$/, '');
	let suffix = '';
	for (const [tail, representative] of PART_TAILS) {
		if (body.endsWith(tail)) {
			body = body.slice(0, -tail.length);
			suffix = representative;
			break;
		}
	}
	return expandFinite(body).map(base => ({ input: base + suffix, base }));
}

function canonicalModel(base: string): string {
	let model = base
		.replace(/^APPLE HDD /i, '')
		.replace(/^(WDC|TOSHIBA|HGST|Hitachi|Synology)\s+/i, '')
		.toUpperCase();
	if (model.startsWith('HDW')) model = model.replace(/(UZSV[AC]|[EX]ZSTA)$/, '');
	return model;
}

function compiledEntries(upstream: FamilyMatch[], overlays: Overlay[], matches: LocalMatch[]) {
	return mergeFamilies(upstream, overlays, matches).map(({ spec, overlay }) => ({
		name: spec.name,
		overlay,
		re: new RegExp(spec.match, 'i'),
	}));
}

function tryExpand(expand: () => string[]): string[] {
	try {
		return expand();
	} catch {
		return [];
	}
}

// A scoped overlay no sampled model reaches: its model_match is disjoint from the family
// regex, or an earlier rule shadows every model it names.
export function unreachableOverlays(upstream: FamilyMatch[], overlays: Overlay[], matches: LocalMatch[] = []) {
	const entries = compiledEntries(upstream, overlays, matches);
	return overlays.flatMap((overlay, index) => {
		if (overlay.model_match === undefined) return [];
		const scope = overlay.model_match;
		const candidates = [
			...tryExpand(() => expandFinite(scope, true)),
			...(overlay.variants ?? []).flatMap(variant => tryExpand(() => inputsFor(variant.match).map(i => i.input))),
		];
		if (!candidates.length) return [{ index, overlay, reason: 'model_match cannot be sampled' }];
		const reached = candidates.some(input => entries.find(entry => entry.re.test(input))?.overlay === overlay);
		return reached ? [] : [{ index, overlay, reason: 'no sampled model selects it' }];
	});
}

export function countResearchCoverage(upstream: FamilyMatch[], overlays: Overlay[], matches: LocalMatch[] = []) {
	const groups = overlays
		.flatMap(overlay => (overlay.variants ?? []).map(variant => ({ overlay, variant })))
		.filter(hasData);
	const entries = compiledEntries(upstream, overlays, matches);
	const models = new Map<string, Model>();
	const reachable = new Set<Group>();
	const unsupportedPatterns: { pattern: string; reason: string }[] = [];
	const unreachable = new Set<string>();
	const shadowed = new Set<string>();
	for (const group of groups) {
		let inputs: { input: string; base: string }[];
		try {
			inputs = inputsFor(group.variant.match);
		} catch (error) {
			unsupportedPatterns.push({ pattern: group.variant.match, reason: (error as Error).message });
			continue;
		}
		for (const { input, base } of inputs) {
			const hit = entries.find(entry => entry.re.test(input));
			const selected = hit?.overlay?.variants?.find(variant => new RegExp(variant.match, 'i').test(input));
			if (!hit || !selected) {
				unreachable.add(input);
				continue;
			}
			if (hit.overlay !== group.overlay || selected !== group.variant) {
				shadowed.add(input);
				continue;
			}
			reachable.add(group);
			const model: Model = {
				model: canonicalModel(base),
				family: hit.name,
				complete: !!complete(group),
				example: input,
				variant: selected.match,
				rpm: selected.rpm ?? null,
				wattage: selected.wattage ?? null,
			};
			const existing = models.get(model.model);
			if (
				existing &&
				!isDeepStrictEqual(
					[existing.family, existing.complete, existing.rpm, existing.wattage],
					[model.family, model.complete, model.rpm, model.wattage],
				)
			)
				throw Error(`Conflicting data for aliases of ${model.model}`);
			if (!existing) models.set(model.model, model);
		}
	}
	const individual = [...models.values()].sort((left, right) => left.model.localeCompare(right.model));
	const rows = [...reachable];
	const familyNames = [...new Set([...upstream, ...matches].map(entry => entry.name))];
	const families = familyNames.map(name => {
		const matching = individual.filter(model => model.family === name);
		const minimumComplete = matching.filter(model => model.complete).length;
		return { name, models: matching.length, complete: minimumComplete, partial: matching.length - minimumComplete };
	});
	return {
		models: individual,
		individual: {
			total: individual.length,
			complete: individual.filter(model => model.complete).length,
			partial: individual.filter(model => !model.complete).length,
		},
		groups: {
			total: rows.length,
			complete: rows.filter(complete).length,
			partial: rows.filter(group => !complete(group)).length,
			rpm: rows.filter(({ variant }) => hasRpm(variant)).length,
			idleWatts: rows.filter(({ variant }) => hasWatts(variant, 'IDLE')).length,
			standbyWatts: rows.filter(({ variant }) => hasWatts(variant, 'STANDBY')).length,
			knownPowerManagement: rows.filter(({ overlay }) => knownPower(overlay)).length,
		},
		families: {
			total: familyNames.length,
			withData: families.filter(family => family.models > 0).length,
			rows: families,
		},
		diagnostics: { unsupportedPatterns, unreachable: [...unreachable].sort(), shadowed: [...shadowed].sort() },
	};
}
