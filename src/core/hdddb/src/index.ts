// Drive spec system — maps drive model strings to power management type and
// translates raw smartctl power state strings to normalized display tiers.
//
// Data source: ../data/hdddb.upstream.yaml + ../data/hdddb.curated.yaml
// (compiled to ../data/generated/hdddb.ts by scripts/build.ts — run
// `bun scripts/build.ts` after edits).
//
// Public API (signatures unchanged from old inline version):
//   matchSpec(model)            → DriveSpec
//   resolveTier(state, spec)    → Tier
//   resolveVariant(model, spec) → DriveVariant | null
//   resolveTierEntry(state, spec) → { tier, source, note? }
//   describeDrive(model)        → DriveProfile  (browser API: what hdddb knows)

import type { DriveProfile, DriveSpec, DriveVariant, ProfileStateSource, RawPowerState, Tier } from '@spinwatch/shared';
import { BASE_STATES, HDDDB } from '../data/generated/hdddb';

export type { DriveProfile, DriveSpec, DriveVariant, Tier };

// Compile regexes once at module load. HDDDB must have 'generic' last.
const compiled = HDDDB.map(spec => ({
	spec,
	re: new RegExp(spec.match, 'i'),
	variants: spec.variants?.map(v => ({ variant: v, re: new RegExp(v.match, 'i') })),
}));

// The generic catch-all — last entry, matches '.*'. matchSpec returns it when
// no model-specific entry matches.
const GENERIC_ENTRY = compiled.at(-1)!;

export function matchSpec(model: string | null | undefined): DriveSpec {
	if (!model) return GENERIC_ENTRY.spec;
	return compiled.find(e => e.re.test(model))?.spec ?? GENERIC_ENTRY.spec;
}

// resolveTier normalises 'ACTIVE or IDLE' → 'ACTIVE' before lookup so it is
// safe to call with either pre- or post-normalised state strings.
//
// Stub entries (seeded from upstream) carry only name + match and have no
// states map, so a lookup on them would otherwise resolve every state to
// 'sleep' — reporting a spinning drive as spun-down. Fall through to the
// generic entry's full state map before defaulting, so a stub behaves like the
// generic fallback until it is researched.
export function resolveTier(rawState: string, spec: DriveSpec): Tier {
	return resolveTierEntry(rawState, spec).tier;
}

// resolveTierEntry is resolveTier plus where the answer came from, so the
// profile the UI shows is the poller's own lookup rather than a copy of it.
export function resolveTierEntry(
	rawState: string,
	spec: DriveSpec,
): { tier: Tier; source: ProfileStateSource; note?: string } {
	const key = normalizeStateKey(rawState) as RawPowerState;
	// Before any lookup: UNREADABLE is not a power level, so no drive's state
	// map can describe it. Without this it would fall through to the `'sleep'`
	// default below and a drive we could not read would be counted as spun
	// down — inflating asleep time and fabricating a wake when it recovers
	// (#204).
	if (key === 'UNREADABLE') return { tier: 'unreadable', source: 'probe' };
	// Likewise for a non-ATA drive whose state the probe never reads (#356).
	if (key === 'UNSUPPORTED') return { tier: 'unsupported', source: 'probe' };
	// A stub with no states map inherits the base defaults; a researched entry
	// uses only its own map (a missing key means 'sleep', so we don't invent
	// tiers the drive doesn't support).
	const entry = (spec.states ?? BASE_STATES)[key];
	if (!entry) return { tier: 'sleep', source: 'fallback' };
	return { tier: entry.tier, source: spec.states ? 'researched' : 'base', ...(entry.note ? { note: entry.note } : {}) };
}

// resolveVariant returns the first DriveVariant whose match regex matches model,
// or null if the spec has no variants or none match.
export function resolveVariant(model: string | null | undefined, spec: DriveSpec): DriveVariant | null {
	if (!model || !spec.variants?.length) return null;
	const entry = compiled.find(e => e.spec.match === spec.match);
	if (!entry?.variants) return null;
	return entry.variants.find(v => v.re.test(model))?.variant ?? null;
}

function normalizeStateKey(raw: string): string {
	const up = raw.trim().toUpperCase();
	return up === 'ACTIVE OR IDLE' ? 'ACTIVE' : up;
}

const PROFILE_STATES: RawPowerState[] = [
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
	'UNREADABLE',
	'UNSUPPORTED',
];

// hdddb is fixed for the life of the process, so a profile depends on the model alone.
const profiles = new Map<string, DriveProfile>();

export function describeDrive(model: string | null | undefined): DriveProfile {
	const key = model ?? '';
	const cached = profiles.get(key);
	if (cached) return cached;
	const spec = matchSpec(model);
	const profile: DriveProfile = {
		name: spec.name,
		match: spec.match,
		generic: spec === GENERIC_ENTRY.spec,
		researched: spec.states !== undefined,
		power_mgmt: spec.power_mgmt ?? 'unknown',
		notes: spec.notes?.trim() || null,
		states: PROFILE_STATES.map(state => ({ state, ...resolveTierEntry(state, spec) })),
		variant: resolveVariant(model, spec),
	};
	profiles.set(key, profile);
	return profile;
}
