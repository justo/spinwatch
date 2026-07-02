// Shared types between web and frontend.

// Raw power state strings as reported by smartctl (ATA CHECK POWER MODE, opcode 0xE5).
// 'ACTIVE OR IDLE' is normalised to 'ACTIVE' before any lookup — it does not appear here.
export type RawPowerState =
	| 'ACTIVE'
	| 'IDLE'
	| 'IDLE_A'
	| 'IDLE_B'
	| 'IDLE_C'
	| 'STANDBY'
	| 'STANDBY_Y'
	| 'STANDBY_Z'
	| 'SLEEP'
	| 'UNKNOWN';

// User-facing 3-tier power abstraction. Maps to physical reality:
//   spinning   = full RPM (ACTIVE / IDLE_A / IDLE_B)
//   low_power  = reduced RPM (IDLE_C — EPC drives only)
//   sleep      = spun down (any STANDBY / SLEEP variant)
export type Tier = 'spinning' | 'low_power' | 'sleep';

export type PowerMgmt = 'apm' | 'epc' | 'both' | 'unknown';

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

// ── Alerts system (#115 / #116) ──────────────────────────────────────────────
// Severity mirrors the dashboard's alert tones (AlertList). An alert is either
// rule-derived (raised/cleared automatically by the alerts engine) or raised
// imperatively from code; both share this one shape and the same storage.
export type AlertSeverity = 'alert' | 'warn' | 'info';

export type Alert = {
	id: number;
	key: string; // stable dedup key, e.g. 'high_wake_frequency:tank'
	rule: string; // rule id, or an imperative source id for code-raised alerts
	severity: AlertSeverity;
	title: string;
	detail: string | null;
	context: Record<string, unknown> | null; // optional structured extras (pool, disk_id, metrics)
	raised_at: number;
	updated_at: number; // bumped whenever a live condition re-fires or its detail changes
	acked_at: number | null; // null = unacknowledged
	cleared_at: number | null; // null = active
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
