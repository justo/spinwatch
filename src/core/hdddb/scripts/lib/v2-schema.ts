import {
	type DriveVariant,
	POWER_DRAW_ORDER,
	type PowerMgmt,
	type StateEntry,
	type WattageSource,
} from '@spinwatch/shared';
import { parse } from 'yaml';

const STATES: ReadonlySet<string> = new Set(POWER_DRAW_ORDER);
const TIERS = new Set(['spinning', 'low_power', 'sleep']);
const POWER_MGMT = new Set(['apm', 'epc', 'both', 'unknown']);
const SOURCES = new Set(['datasheet', 'measured', 'review', 'community']);
const DEEPEST = new Set(['normal_idle', 'heads_unloaded_full_rpm', 'reduced_rpm', 'motor_stopped']);

export type ApmBand = {
	min: number;
	max: number;
	deepest: 'normal_idle' | 'heads_unloaded_full_rpm' | 'reduced_rpm' | 'motor_stopped';
	delay?: { at_min_s: number; step_s?: number };
};
export type ApmPolicy = { exclusive_with_epc?: boolean; bands: ApmBand[] };
export type PowerTable = { source: WattageSource; watts: NonNullable<DriveVariant['wattage']>; samples: number };
export type StateMap = Record<string, StateEntry>;

// One accepted device string, or an anchored part number with an open tail.
export type Spelling = { text: string; stem: string; tail: string; samples: string[]; re: RegExp };

export type Model = {
	id: string;
	family: string;
	spellings: Spelling[];
	rpm?: number;
	rpm_source?: WattageSource;
	power_mgmt: PowerMgmt;
	states?: string;
	watts?: string;
	apm?: string;
	notes?: string;
};

export type Doc = {
	models: Map<string, Model>;
	stateMaps: Map<string, StateMap>;
	powerTables: Map<string, PowerTable>;
	apmPolicies: Map<string, ApmPolicy>;
	legacyScopes: Map<string, string[]>;
};

type Raw = Record<string, unknown>;

export function assert(cond: unknown, message: string): asserts cond {
	if (!cond) throw new Error(message);
}

function mapping(value: unknown, ctx: string, allowed?: string[]): Raw {
	assert(typeof value === 'object' && value !== null && !Array.isArray(value), `${ctx}: must be a mapping`);
	for (const key of Object.keys(value)) assert(!allowed || allowed.includes(key), `${ctx}: unknown key '${key}'`);
	return value as Raw;
}

function strings(value: unknown, ctx: string): string[] {
	assert(Array.isArray(value), `${ctx}: must be a list`);
	for (const item of value) assert(typeof item === 'string' && item.length > 0, `${ctx}: entries must be strings`);
	return value as string[];
}

function oneOf<T extends string>(value: unknown, valid: Set<string>, ctx: string): T {
	assert(typeof value === 'string' && valid.has(value), `${ctx}: invalid value '${value}'`);
	return value as T;
}

function text(value: unknown, ctx: string): string {
	assert(typeof value === 'string' && value.trim().length > 0, `${ctx}: must be non-empty text`);
	return value;
}

function records<T>(value: unknown, ctx: string, read: (raw: unknown, ctx: string) => T): Map<string, T> {
	return new Map(
		Object.entries(mapping(value ?? {}, ctx)).map(([id, raw]) => {
			assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id), `${ctx}: invalid id '${id}'`);
			return [id, read(raw, `${ctx}.${id}`)];
		}),
	);
}

export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function literal(name: string, ctx: string): Spelling {
	assert(/^[\x20-\x7e]+$/.test(name) && name.trim() === name, `${ctx}: invalid name '${name}'`);
	const stem = escapeRegex(name);
	return { text: name, stem, tail: '', samples: [name], re: new RegExp(`^${stem}$`, 'i') };
}

// Tails are limited to forms whose overlap with every other spelling can be decided.
// Sample a suffix and, where permitted, an absent or empty suffix.
export const TAILS: Record<string, string[]> = {
	'-.+': ['-example'],
	'-.*': ['-example', '-'],
	'(?:-.+)?': ['-example', ''],
	'(?:-.*)?': ['-example', '', '-'],
};

function pattern(source: string, ctx: string): Spelling {
	const tail = Object.keys(TAILS).find(candidate => source.endsWith(`${candidate}$`));
	assert(source.startsWith('^') && tail, `${ctx}: '${source}' must be ^part-number, a supported tail, then $`);
	const stem = source.slice(1, -tail.length - 1);
	assert(/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(stem), `${ctx}: '${source}' must start with a literal part number`);
	return { text: source, stem, tail, samples: TAILS[tail]!.map(end => stem + end), re: new RegExp(source, 'i') };
}

function overlaps(a: Spelling, b: Spelling): boolean {
	if (!a.tail || !b.tail) return a.tail ? a.re.test(b.text) : b.re.test(a.text);
	const [short, long] = [a, b].sort((x, y) => x.stem.length - y.stem.length) as [Spelling, Spelling];
	const same = short.stem.length === long.stem.length;
	return same ? short.stem.toUpperCase() === long.stem.toUpperCase() : short.re.test(`${long.stem}-x`);
}

function readStates(raw: unknown, ctx: string): StateMap {
	const states: StateMap = {};
	for (const [state, value] of Object.entries(mapping(raw, ctx))) {
		assert(STATES.has(state), `${ctx}: unknown state '${state}'`);
		const entry = typeof value === 'string' ? { tier: value } : mapping(value, `${ctx}.${state}`, ['tier', 'note']);
		states[state] = {
			tier: oneOf(entry.tier, TIERS, `${ctx}.${state}`),
			...('note' in entry && { note: text(entry.note, `${ctx}.${state}.note`) }),
		};
	}
	assert(Object.keys(states).length > 0, `${ctx}: must map at least one state`);
	return states;
}

function readTable(raw: unknown, ctx: string): PowerTable {
	const table = mapping(raw, ctx, ['source', 'watts', 'samples']);
	const { samples = 1 } = table;
	assert(
		typeof samples === 'number' && Number.isSafeInteger(samples) && samples > 0,
		`${ctx}.samples: must be a positive integer`,
	);
	const watts = mapping(table.watts, `${ctx}.watts`);
	assert(Object.keys(watts).length > 0, `${ctx}.watts: must list at least one state`);
	for (const [state, value] of Object.entries(watts)) {
		assert(STATES.has(state), `${ctx}.watts: unknown state '${state}'`);
		assert(
			Number.isFinite(value) && (value as number) >= 0,
			`${ctx}.watts.${state}: must be a finite, non-negative number`,
		);
	}
	return {
		source: oneOf(table.source, SOURCES, `${ctx}.source`),
		watts: watts as PowerTable['watts'],
		samples,
	};
}

function readApm(raw: unknown, ctx: string): ApmPolicy {
	const policy = mapping(raw, ctx, ['exclusive_with_epc', 'bands']);
	const exclusive = policy.exclusive_with_epc;
	assert(exclusive === undefined || typeof exclusive === 'boolean', `${ctx}.exclusive_with_epc: must be true or false`);
	assert(Array.isArray(policy.bands) && policy.bands.length > 0, `${ctx}.bands: must be a non-empty list`);
	const bands = policy.bands.map((value, i): ApmBand => {
		const at = `${ctx}.bands[${i}]`;
		const band = mapping(value, at, ['min', 'max', 'deepest', 'delay']);
		const { min, max } = band as { min: number; max: number };
		assert(Number.isInteger(min) && Number.isInteger(max), `${at}: min and max must be integers`);
		assert(min >= 1 && max <= 254 && min <= max, `${at}: range must be within 1-254 and not inverted`);
		const deepest = oneOf<ApmBand['deepest']>(band.deepest, DEEPEST, `${at}.deepest`);
		if (band.delay === undefined) return { min, max, deepest };
		assert(deepest !== 'normal_idle', `${at}: normal_idle has no deeper transition to delay`);
		const delay = mapping(band.delay, `${at}.delay`, ['at_min_s', 'step_s']) as ApmBand['delay'] & Raw;
		const { at_min_s, step_s = 0 } = delay;
		for (const seconds of [at_min_s, at_min_s + (max - min) * step_s])
			assert(
				Number.isSafeInteger(step_s) && Number.isSafeInteger(seconds) && seconds > 0,
				`${at}.delay: must be a positive whole number of seconds at both ends`,
			);
		return { min, max, deepest, delay };
	});
	const ordered = [...bands].sort((a, b) => a.min - b.min);
	for (const [i, band] of ordered.entries())
		assert(!i || band.min > ordered[i - 1]!.max, `${ctx}.bands: level ${band.min} is in more than one band`);
	return { ...(exclusive !== undefined && { exclusive_with_epc: exclusive }), bands: ordered };
}

const MODEL_KEYS = [
	'names',
	'patterns',
	'family',
	'rpm',
	'rpm_source',
	'power_mgmt',
	'states',
	'watts',
	'apm',
	'notes',
];

function readModel(raw: unknown, ctx: string, id: string): Model {
	const model = mapping(raw, ctx, MODEL_KEYS);
	const spellings = [
		...strings(model.names ?? [], `${ctx}.names`).map(name => literal(name, `${ctx}.names`)),
		...strings(model.patterns ?? [], `${ctx}.patterns`).map(source => pattern(source, `${ctx}.patterns`)),
	];
	assert(spellings.length > 0, `${ctx}: must list names or patterns`);
	const { rpm, rpm_source } = model;
	assert(rpm === undefined || (Number.isInteger(rpm) && (rpm as number) > 0), `${ctx}.rpm: must be a positive integer`);
	if (rpm_source !== undefined) {
		assert(rpm !== undefined, `${ctx}: rpm_source needs an rpm`);
		assert(model.watts === undefined, `${ctx}: the runtime has one source label, which the power table supplies`);
	}
	const reference = (key: 'states' | 'watts' | 'apm') =>
		model[key] === undefined ? {} : { [key]: text(model[key], `${ctx}.${key}`) };
	const power_mgmt = oneOf<PowerMgmt>(model.power_mgmt ?? 'unknown', POWER_MGMT, `${ctx}.power_mgmt`);
	assert(
		model.apm === undefined || power_mgmt === 'apm' || power_mgmt === 'both',
		`${ctx}: an APM policy needs power_mgmt apm or both`,
	);
	return {
		id,
		family: text(model.family, `${ctx}.family`),
		spellings,
		power_mgmt,
		...(rpm !== undefined && { rpm: rpm as number }),
		...(rpm_source !== undefined && { rpm_source: oneOf<WattageSource>(rpm_source, SOURCES, `${ctx}.rpm_source`) }),
		...reference('states'),
		...reference('watts'),
		...reference('apm'),
		...(model.notes !== undefined && { notes: text(model.notes, `${ctx}.notes`) }),
	};
}

export function parseDoc(yaml: string): Doc {
	const root = mapping(parse(yaml), 'hdddb v2', [
		'schema_version',
		'models',
		'state_maps',
		'power_tables',
		'apm_policies',
		'legacy_scopes',
	]);
	assert(root.schema_version === 2, `hdddb v2: unsupported schema_version '${root.schema_version}'`);
	const doc: Doc = {
		models: records(root.models, 'models', (raw, ctx) => readModel(raw, ctx, ctx.slice('models.'.length))),
		stateMaps: records(root.state_maps, 'state_maps', readStates),
		powerTables: records(root.power_tables, 'power_tables', readTable),
		apmPolicies: records(root.apm_policies, 'apm_policies', readApm),
		legacyScopes: new Map(
			Object.entries(mapping(root.legacy_scopes ?? {}, 'legacy_scopes')).map(([family, scopes]) => [
				family,
				strings(scopes, `legacy_scopes[${family}]`),
			]),
		),
	};
	assert(doc.models.size > 0, 'models: must define at least one model');
	const models = [...doc.models.values()];
	for (const [key, section, kind] of [
		['states', doc.stateMaps, 'state_maps'],
		['watts', doc.powerTables, 'power_tables'],
		['apm', doc.apmPolicies, 'apm_policies'],
	] as const) {
		for (const model of models) {
			const id = model[key];
			assert(id === undefined || section.has(id), `models.${model.id}.${key}: no ${kind} record '${id}'`);
		}
		for (const id of section.keys())
			assert(
				models.some(model => model[key] === id),
				`${kind}.${id}: no model uses it`,
			);
	}
	for (const family of doc.legacyScopes.keys())
		assert(
			models.some(model => model.family === family),
			`legacy_scopes: no model belongs to '${family}'`,
		);
	const owners = models.flatMap(model => model.spellings.map(spelling => ({ model, spelling })));
	for (const [i, a] of owners.entries())
		for (const b of owners.slice(i + 1))
			assert(
				!overlaps(a.spelling, b.spelling),
				`'${a.spelling.text}' (${a.model.id}) and '${b.spelling.text}' (${b.model.id}) claim the same device string`,
			);
	return doc;
}

export function findModel(doc: Doc, device: string): Model | undefined {
	return [...doc.models.values()].find(model => model.spellings.some(spelling => spelling.re.test(device)));
}
