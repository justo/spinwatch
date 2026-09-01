// The HDDDB drive-spec shape, shared by the generator, the server and the UI.

import type { PowerMgmt, RawPowerState, Tier } from './power';

// Where wattage data for a DriveVariant came from.
export type WattageSource = 'datasheet' | 'measured' | 'review' | 'community';

// Per-state entry in a DriveSpec.states map.
export type StateEntry = {
	tier: Tier;
	note?: string; // known quirks or caveats for this state on this drive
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
	notes?: string; // drive-level caveats (firmware bugs, APM interactions, etc.)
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
