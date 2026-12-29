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
//   resolveTierEntry(state, spec) → { tier, source, label? }
//   describeDrive(model)        → DriveProfile  (browser API: what hdddb knows)
//   tierFingerprint             → string

import type { DriveProfile, DriveSpec, DriveVariant, ProfileStateSource, RawPowerState, Tier } from '@spinwatch/shared';
import { defaultPowerTier, normalizeRawPowerState } from '@spinwatch/shared';
import { HDDDB, TIER_FINGERPRINT } from '../data/generated/hdddb';
import { comparablePower, distinctPowerProfiles, type TypicalPower, typicalPower } from './typical';

export type { DriveProfile, DriveSpec, DriveVariant, Tier };

// Changes only when some model's raw state could resolve to a different tier (#512).
export const tierFingerprint = TIER_FINGERPRINT;

// Compile regexes once at module load. HDDDB must have 'generic' last.
const compiled = HDDDB.map(spec => ({
	spec,
	re: new RegExp(spec.match, 'i'),
	variants: spec.variants?.map(v => ({ variant: v, re: new RegExp(v.match, 'i') })),
}));

// The generic catch-all — last entry, matches '.*'. matchSpec returns it when
// no model-specific entry matches.
const GENERIC_ENTRY = compiled.at(-1)!;

const SPEC_NAMES = new Set(HDDDB.map(spec => spec.name));

export function isCatalogSpecName(name: string): boolean {
	return SPEC_NAMES.has(name);
}

export function matchSpec(model: string | null | undefined): DriveSpec {
	if (!model) return GENERIC_ENTRY.spec;
	return compiled.find(e => e.re.test(model))?.spec ?? GENERIC_ENTRY.spec;
}

// resolveTier normalises 'ACTIVE or IDLE' → 'ACTIVE' before lookup so it is
// safe to call with either pre- or post-normalised state strings.
//
// Omitted states inherit generic estimates, marked as such in the profile.
export function resolveTier(rawState: string, spec: DriveSpec): Tier {
	return resolveTierEntry(rawState, spec).tier;
}

// resolveTierEntry is resolveTier plus where the answer came from, so the
// profile the UI shows is the poller's own lookup rather than a copy of it.
export function resolveTierEntry(
	rawState: string,
	spec: DriveSpec,
): { tier: Tier; source: ProfileStateSource; label?: string } {
	const key = normalizeRawPowerState(rawState);
	if (key.startsWith('UNKNOWN')) return { tier: 'unreadable', source: 'unrecognised' };
	// Ahead of the entry's own map: these name no power level, so no entry may tier them (#204, #356).
	if (key === 'UNREADABLE') return { tier: 'unreadable', source: 'probe' };
	if (key === 'UNSUPPORTED') return { tier: 'unsupported', source: 'probe' };
	const own = Object.hasOwn(spec.states ?? {}, key) ? spec.states?.[key] : undefined;
	if (own) return { tier: own.tier, source: 'researched', ...(own.label ? { label: own.label } : {}) };
	if (key === 'ACTIVE') return { tier: 'spinning', source: 'standard' };
	const base = defaultPowerTier(key);
	if (base) return { tier: base, source: spec.states ? 'fallback' : 'base' };
	return { tier: 'unreadable', source: 'unrecognised' };
}

// resolveVariant returns the first DriveVariant whose match regex matches model,
// or null if the spec has no variants or none match.
export function resolveVariant(model: string | null | undefined, spec: DriveSpec): DriveVariant | null {
	if (!model || !spec.variants?.length) return null;
	const entry = compiled.find(e => e.spec.match === spec.match);
	if (!entry?.variants) return null;
	return entry.variants.find(v => v.re.test(model))?.variant ?? null;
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
		tip: spec.tip ?? null,
		states: PROFILE_STATES.map(state => ({ state, ...resolveTierEntry(state, spec) })),
		variant: resolveVariant(model, spec),
	};
	profiles.set(key, profile);
	return profile;
}

// hdddb is fixed for the life of the process, so the typical profile is too.
export { type TypicalPower, typicalPower };
let typicalCache: TypicalPower | null = null;
export function typicalDrivePower(): TypicalPower {
	typicalCache ??= typicalPower(HDDDB.flatMap(spec => spec.variants ?? []));
	return typicalCache;
}

const familyPowerCache = new Map<string, TypicalPower>();
const rpmPowerCache = new Map<number, TypicalPower>();

export function comparableDrivePower(model: string | null): TypicalPower {
	const profile = describeDrive(model);
	const global = typicalDrivePower();
	if (profile.generic) return global;
	let family = familyPowerCache.get(profile.name);
	if (!family) {
		const variants = HDDDB.filter(spec => spec.name === profile.name).flatMap(spec => spec.variants ?? []);
		family = typicalPower(distinctPowerProfiles(variants));
		familyPowerCache.set(profile.name, family);
	}
	const rpm = profile.variant?.rpm;
	let rpmPower = rpm === undefined ? undefined : rpmPowerCache.get(rpm);
	if (rpm !== undefined && !rpmPower) {
		const variants = HDDDB.flatMap(spec => spec.variants ?? []).filter(variant => variant.rpm === rpm);
		rpmPower = typicalPower(distinctPowerProfiles(variants));
		rpmPowerCache.set(rpm, rpmPower);
	}
	return { ...comparablePower(global, family, rpmPower), familyName: profile.name };
}
