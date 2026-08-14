// Merges data/hdddb.upstream.yaml (machine-owned, name + match) with the
// power-state overlays in data/hdddb.curated.yaml (human-owned) and emits
// data/generated/hdddb.ts.
//
// For each upstream entry, the first curated overlay whose `name_match` regex
// matches the entry's `name` contributes power_mgmt / states / notes / variants;
// `match` always comes from upstream. The curated `generic` entry (match: '.*')
// is appended last as the fallback.
//
// Run: bun scripts/build.ts  (from src/core/hdddb/)

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(import.meta.dir, '..');
const UPSTREAM_PATH = resolve(ROOT, 'data/hdddb.upstream.yaml');
const CURATED_PATH = resolve(ROOT, 'data/hdddb.curated.yaml');
const OUT_DIR = resolve(ROOT, 'data/generated');
const OUT_PATH = resolve(OUT_DIR, 'hdddb.ts');

const VALID_TIERS = new Set(['spinning', 'low_power', 'sleep']);
const VALID_PMGMT = new Set(['apm', 'epc', 'both', 'unknown']);
const VALID_SOURCES = new Set(['datasheet', 'measured', 'review', 'community']);
const VALID_STATES = new Set([
	'ACTIVE',
	'IDLE',
	'IDLE_A',
	'IDLE_B',
	'IDLE_C',
	'STANDBY',
	'STANDBY_Y',
	'STANDBY_Z',
	'SLEEP',
	'UNKNOWN',
]);

type Raw = Record<string, unknown>;

function assert(cond: boolean, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

// Fields an overlay contributes to an upstream entry. `name`/`match` are never
// overlaid — those always come from upstream.
const OVERLAY_FIELDS = ['power_mgmt', 'states', 'notes', 'variants'] as const;

function validateStatesMap(states: Raw, ctx: string): void {
	assert(typeof states === 'object', `${ctx}: states must be an object`);
	for (const [key, val] of Object.entries(states)) {
		assert(VALID_STATES.has(key), `${ctx}: unknown state key '${key}'`);
		const se = val as Raw;
		assert(VALID_TIERS.has(se.tier as string), `${ctx}.${key}: invalid tier '${se.tier}'`);
		if (se.note !== undefined) assert(typeof se.note === 'string', `${ctx}.${key}: note must be string`);
	}
}

function validateEntry(e: Raw, i: number): void {
	const ctx = `entry[${i}] match=${JSON.stringify(e.match)}`;
	assert(typeof e.name === 'string', `${ctx}: missing name`);
	assert(typeof e.match === 'string', `${ctx}: missing match`);

	try {
		new RegExp(e.match as string, 'i');
	} catch {
		throw new Error(`${ctx}: match regex is invalid: ${e.match}`);
	}

	if (e.power_mgmt !== undefined)
		assert(VALID_PMGMT.has(e.power_mgmt as string), `${ctx}: invalid power_mgmt '${e.power_mgmt}'`);

	if (e.states !== undefined) validateStatesMap(e.states as Raw, `${ctx}.states`);

	if (e.notes !== undefined) assert(typeof e.notes === 'string', `${ctx}: notes must be string`);

	if (e.variants !== undefined) {
		assert(Array.isArray(e.variants), `${ctx}: variants must be array`);
		for (const [vi, v] of (e.variants as Raw[]).entries()) {
			const vctx = `${ctx}.variants[${vi}]`;
			assert(typeof v.match === 'string', `${vctx}: missing match`);
			try {
				new RegExp(v.match as string, 'i');
			} catch {
				throw new Error(`${vctx}: match regex is invalid: ${v.match}`);
			}
			if (v.rpm !== undefined) assert(typeof v.rpm === 'number', `${vctx}: rpm must be number`);
			if (v.source !== undefined)
				assert(VALID_SOURCES.has(v.source as string), `${vctx}: invalid source '${v.source}'`);
			if (v.wattage !== undefined) {
				assert(typeof v.wattage === 'object', `${vctx}: wattage must be object`);
				for (const [k, w] of Object.entries(v.wattage as Raw)) {
					assert(VALID_STATES.has(k), `${vctx}.wattage: unknown state '${k}'`);
					assert(typeof w === 'number', `${vctx}.wattage.${k}: must be number`);
				}
			}
		}
	}
}

// ─── Load upstream stubs ──────────────────────────────────────────────────────

const upstream = parse(readFileSync(UPSTREAM_PATH, 'utf8')) as Raw[];
assert(Array.isArray(upstream) && upstream.length > 0, 'hdddb.upstream.yaml must be a non-empty array');

// ─── Load curated overlays + generic fallback ─────────────────────────────────

const curated = parse(readFileSync(CURATED_PATH, 'utf8')) as { base?: Raw; overlays?: Raw[]; generic?: Raw };
const overlays = curated.overlays ?? [];
assert(Array.isArray(overlays), 'hdddb.curated.yaml: overlays must be an array');
assert(typeof curated.base === 'object' && curated.base !== null, 'hdddb.curated.yaml: missing base state map');
assert(typeof curated.generic === 'object' && curated.generic !== null, 'hdddb.curated.yaml: missing generic entry');

// base is the default state→tier map inherited by every drive without its own
// researched `states` (all bare upstream stubs, plus generic).
const base = curated.base as Raw;
validateStatesMap(base, 'base');

const compiledOverlays = overlays.map((o, i) => {
	const nm = o.name_match;
	assert(typeof nm === 'string', `overlay[${i}]: missing name_match`);
	try {
		return { re: new RegExp(nm, 'i'), overlay: o, matched: 0 };
	} catch {
		throw new Error(`overlay[${i}]: name_match regex is invalid: ${nm}`);
	}
});

// ─── Merge: overlay power data onto each upstream entry ────────────────────────

const merged: Raw[] = upstream.map(entry => {
	const name = entry.name as string;
	const hit = compiledOverlays.find(c => c.re.test(name));
	if (!hit) return { name, match: entry.match };
	hit.matched++;
	const out: Raw = { name, match: entry.match };
	for (const f of OVERLAY_FIELDS) if (hit.overlay[f] !== undefined) out[f] = hit.overlay[f];
	return out;
});

// Generic catch-all, always last, always match '.*'. A named stub with no
// `states` of its own — it inherits base at lookup time like any stub.
const generic: Raw = { ...curated.generic, match: '.*' };
assert(generic.states === undefined, 'generic must not define its own states — it inherits base');
merged.push(generic);

// ─── Validate ─────────────────────────────────────────────────────────────────

assert((merged.at(-1) as Raw)?.match === '.*', 'last entry must be the generic fallback with match: ".*"');
for (const [i, entry] of merged.entries()) validateEntry(entry, i);

// A curated overlay that matches no upstream family is dead — usually an
// upstream rename stranded it. Warn (non-fatal) so it gets noticed.
for (const [i, c] of compiledOverlays.entries()) {
	if (c.matched === 0)
		console.warn(`⚠ overlay[${i}] name_match=${JSON.stringify(c.overlay.name_match)} matched no upstream family`);
}

// ─── Emit ─────────────────────────────────────────────────────────────────────

mkdirSync(OUT_DIR, { recursive: true });

const banner = [
	'// DO NOT EDIT — generated by scripts/build.ts from data/hdddb.upstream.yaml + data/hdddb.curated.yaml.',
	'// Run `bun scripts/build.ts` from src/core/hdddb/ to regenerate.',
	"import type { DriveSpec } from '@spinwatch/shared'",
	'',
].join('\n');

// BASE_STATES is the default state→tier map inherited by any DriveSpec without
// its own `states` (every bare upstream stub, plus the generic catch-all).
const baseExport = `export const BASE_STATES: NonNullable<DriveSpec['states']> = ${JSON.stringify(base, null, 2)}\n\n`;

writeFileSync(OUT_PATH, `${banner}${baseExport}export const HDDDB: DriveSpec[] = ${JSON.stringify(merged, null, 2)}\n`);
const overlaid = merged.filter(e => e.states !== undefined).length;
console.log(`hdddb: wrote ${merged.length} entries (${overlaid} with power data) → data/generated/hdddb.ts`);
