// Merge upstream families and human-owned matching/power corrections.
// Run: bun scripts/build.ts (from src/core/hdddb/)

import { mkdirSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { tierFingerprint } from './lib/fingerprint';
import { loadSources } from './lib/load';
import { mergeFamilies } from './lib/merge';
import { unreachableOverlays } from './lib/research-coverage';
import { compileV2 } from './lib/v2';

const ROOT = resolve(import.meta.dir, '..');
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
]);

type Raw = Record<string, unknown>;

function assert(cond: boolean, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

// The app shows these beside a value, so they must stay a few words long.
const SHOWN_MAX = 48;
const isShort = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= SHOWN_MAX;

function validateStatesMap(states: Raw, ctx: string): void {
	assert(typeof states === 'object', `${ctx}: states must be an object`);
	for (const [key, val] of Object.entries(states)) {
		assert(VALID_STATES.has(key), `${ctx}: unknown state key '${key}'`);
		const se = val as Raw;
		assert(VALID_TIERS.has(se.tier as string), `${ctx}.${key}: invalid tier '${se.tier}'`);
		assert(key !== 'ACTIVE' || se.tier === 'spinning', `${ctx}.ACTIVE: must be spinning`);
		if (se.note !== undefined) assert(typeof se.note === 'string', `${ctx}.${key}: note must be string`);
		if (se.label !== undefined) assert(isShort(se.label), `${ctx}.${key}: label must be 1-${SHOWN_MAX} characters`);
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
	if (e.tip !== undefined) assert(isShort(e.tip), `${ctx}: tip must be 1-${SHOWN_MAX} characters`);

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

// ─── Load + merge ─────────────────────────────────────────────────────────────

const sources = loadSources();
const { upstream, overlays, matches, generic: curatedGeneric } = sources;
const entries = mergeFamilies(upstream, overlays, matches);
const merged: Raw[] = entries.map(entry => ({ ...entry.spec }));

// Generic catch-all, always last, always match '.*'. A named stub with no
// `states` of its own — it inherits generic defaults at lookup time like any stub.
const generic: Raw = { ...curatedGeneric, match: '.*' };
assert(generic.states === undefined, 'generic must not define its own states — it inherits generic defaults');
merged.push(generic);

// ─── Validate ─────────────────────────────────────────────────────────────────

assert((merged.at(-1) as Raw)?.match === '.*', 'last entry must be the generic fallback with match: ".*"');
for (const [i, entry] of merged.entries()) validateEntry(entry, i);
const { tierEntries, samples } = compileV2(sources, entries);

// A curated overlay that matches no upstream family is dead — usually an
// upstream rename stranded it. Warn (non-fatal) so it gets noticed.
for (const [i, overlay] of overlays.entries()) {
	if (!entries.some(entry => entry.overlay === overlay))
		console.warn(`⚠ overlay[${i}] name_match=${JSON.stringify(overlay.name_match)} matched no upstream family`);
}
for (const { index, overlay, reason } of unreachableOverlays(upstream, overlays, matches))
	console.warn(`⚠ overlay[${index}] name_match=${JSON.stringify(overlay.name_match)} is unreachable: ${reason}`);

// ─── Emit ─────────────────────────────────────────────────────────────────────

mkdirSync(OUT_DIR, { recursive: true });

const banner = [
	'// DO NOT EDIT — generated by scripts/build.ts from data/*.yaml.',
	'// Run `bun scripts/build.ts` from src/core/hdddb/ to regenerate.',
	"import type { DriveSpec, DriveVariant } from '@spinwatch/shared'",
	'',
].join('\n');

writeFileSync(
	OUT_PATH,
	`${banner}export const TIER_FINGERPRINT = '${tierFingerprint([...tierEntries, generic], VALID_STATES)}'\n\n` +
		`export const POWER_SAMPLES: Pick<DriveVariant, 'wattage'>[] = ${JSON.stringify(samples, null, 2)}\n\n` +
		`export const HDDDB: DriveSpec[] = ${JSON.stringify(merged, null, 2)}\n`,
);
const overlaid = merged.filter(e => e.states !== undefined).length;
console.log(`hdddb: wrote ${merged.length} entries (${overlaid} with power data) → data/generated/hdddb.ts`);
