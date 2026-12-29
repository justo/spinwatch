// The HDDDB drive-spec shape, shared by the generator, the server and the UI.

import type { PowerMgmt, RawPowerState, Tier } from './power';

// Where wattage data for a DriveVariant came from.
export type WattageSource = 'datasheet' | 'measured' | 'review' | 'community';

// Per-state entry in a DriveSpec.states map.
export type StateEntry = {
	tier: Tier;
	note?: string; // research record: known quirks or caveats; not shown in the app
	label?: string; // a few words shown beside the tier, e.g. "heads parked"
};

// Capacity/RPM variant of a drive family — carries optional wattage data.
export type DriveVariant = {
	match: string; // regex string; compiled case-insensitively
	rpm?: number;
	source?: WattageSource;
	wattage?: Partial<Record<RawPowerState, number>>; // watts per state; null if unknown
};

// One entry in the HDDDB. Generic (match: '.*') must be last in the array.
// Stub entries (seeded from upstream) have only name + match; all other fields
// are added as drives are researched.
export type DriveSpec = {
	name: string; // display name
	match: string; // regex string; compiled case-insensitively at runtime
	power_mgmt?: PowerMgmt;
	states?: Partial<Record<RawPowerState, StateEntry>>;
	notes?: string; // research record: caveats and sources; not shown in the app
	tip?: string; // one short line shown to the user
	variants?: DriveVariant[];
};

// Shape produced by runtime drive discovery (future probe feature).
// This is the community submission payload — not stored in the running HDDDB.
export type DiscoveredProfile = {
	model: string;
	serial_prefix: string; // first 4 chars only (privacy)
	firmware: string;
	power_mgmt_detected: PowerMgmt;
	observed_states: RawPowerState[];
	smartctl_version: string;
	submitted_at?: string; // ISO 8601; stamped when packaged for submission
};

// 'researched' includes specifications and observations; evidence lives in PRs.
// Where a profile row's tier came from. 'fallback' is a state a researched entry
// omits, which takes the ATA base tier; 'standard' is ACTIVE, which means spinning
// on every drive, so it is never an assumption; 'probe' is UNREADABLE or UNSUPPORTED;
// 'unrecognised' is UNKNOWN or any other string the base does not name.
export type ProfileStateSource = 'researched' | 'standard' | 'base' | 'fallback' | 'probe' | 'unrecognised';

export type ProfileState = {
	state: RawPowerState;
	tier: Tier;
	source: ProfileStateSource;
	label?: string;
};

// What hdddb knows about one drive model, as the browser API ships it.
export type DriveProfile = {
	name: string;
	match: string;
	generic: boolean;
	researched: boolean;
	power_mgmt: PowerMgmt;
	tip: string | null;
	states: ProfileState[];
	variant: DriveVariant | null;
};

// Estimated watts for the levels a model has no datasheet figure for, by model
// ('' where a drive reports none) and state. The Power page's Estimate mode uses the same figures.
export type WattEstimates = Record<string, Partial<Record<RawPowerState, { watts: number; basis: string }>>>;
