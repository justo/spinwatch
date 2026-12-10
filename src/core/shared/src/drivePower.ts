import type { RawPowerState, Tier } from './power';

// Per-drive energy estimate (#564), served on GET /api/disks/:id/power and
// GET /api/power. Wattage comes from model profiles and, when requested,
// typical-drive estimates. A null figure means the window holds time we cannot price.

// One recorded reading as priced. 'ACTIVE' readings are ATA 0xFF ("active or
// idle"): their time is split by measured busy time into an ACTIVE row and an
// IDLE row, both with `reading: 'ACTIVE'` and `split: true`.
export type PowerStateRow = {
	reading: RawPowerState;
	priced_as: RawPowerState;
	tier: Tier;
	split: boolean;
	// No datasheet ACTIVE figure: busy time is priced at the reading's idle wattage.
	assumed: boolean;
	typical?: boolean;
	estimate_basis?: string;
	estimate_source?: string;
	seconds: number;
	watts: number | null;
	wh: number | null;
};

// Why a figure is missing or bounded.
export type PowerCaveat =
	| 'no_profile' // hdddb has no wattage for this model
	| 'unpriced_state' // time in a state the profile has no wattage for
	| 'busy_unmeasured' // awake time with no busy-time record, priced at IDLE (a lower bound)
	| 'active_assumed_idle'; // no datasheet ACTIVE figure: busy time priced at idle (a lower bound)

// Figures that use a typical-drive wattage for at least part of their calculation.
export type TypicalPowerFigures = { used?: true; saved?: true; no_standby?: true };

export type PowerTotals = {
	observed_seconds: number; // covered time with a readable state
	unobserved_seconds: number; // outside monitoring coverage, or unreadable
	busy_seconds: number; // measured io_ticks within ACTIVE readings
	standby_seconds: number; // tier 'sleep'
	standby_periods: number;
	longest_standby_seconds: number | null;
	wakes: number;
	used_wh: number | null;
	no_standby_wh: number | null; // the same window had the drive never entered standby
	saved_wh: number | null; // standby time × (W before standby − W in standby)
	saved_pct: number | null; // saved / no_standby
	avg_w: number | null;
	typical?: TypicalPowerFigures;
	// Awake time between the last measured IO and entering standby: what the
	// standby timer cost. Null when no standby period had platter data before it.
	timer_tail: { seconds: number; wh: number | null; periods: number; typical?: true } | null;
	// The awake state standby most often replaced: the idle draw standby saves against.
	baseline: { state: RawPowerState; watts: number | null; typical?: true } | null;
	unpriced: RawPowerState[];
	caveats: PowerCaveat[];
};

export type PowerBin = {
	from: number;
	to: number;
	seconds: { busy: number; awake: number; low_power: number; standby: number; unobserved: number };
	used_wh: number | null;
	no_standby_wh: number | null;
	avg_w: number | null; // used_wh over observed time
	no_standby_avg_w: number | null;
	wakes: number;
	typical?: TypicalPowerFigures;
	// Observed seconds by the state they were priced as (busy time under ACTIVE),
	// so the DRAW line can be placed even where a state has no wattage.
	by_state: Partial<Record<RawPowerState, number>>;
};

// watts null: the drive used this state but the datasheet gives no figure for it.
// guess: where to draw an unpriced level. typical: the plotted watts use a typical-drive estimate.
export type PowerLevel = {
	state: RawPowerState;
	watts: number | null;
	used: boolean;
	guess?: number | null;
	typical?: boolean;
	estimate_basis?: string;
	estimate_source?: string;
};

// Power states from the highest draw to the lowest.
export const POWER_DRAW_ORDER: RawPowerState[] = [
	'ACTIVE',
	'IDLE',
	'IDLE_A',
	'IDLE_B',
	'IDLE_C',
	'STANDBY_Y',
	'STANDBY',
	'STANDBY_Z',
	'SLEEP',
];

export type PowerNow = {
	reading: RawPowerState | null;
	since: number | null;
	watts: number | null; // awake readings use the last measured minutes' busy share
	lower_bound: boolean; // awake with no recent busy-time record: priced as not busy
	typical?: true;
};

export type DrivePower = {
	disk_id: number;
	from: number;
	to: number;
	wattage_source: string | null; // 'datasheet' | 'measured' | …; null without a profile
	levels: PowerLevel[];
	now: PowerNow;
	totals: PowerTotals;
	states: PowerStateRow[];
	bins: PowerBin[];
};

export type FleetPowerDrive = {
	disk_id: number;
	now: PowerNow;
	totals: Pick<
		PowerTotals,
		'used_wh' | 'saved_wh' | 'no_standby_wh' | 'standby_seconds' | 'observed_seconds' | 'wakes' | 'caveats' | 'typical'
	>;
	day: PowerBin[]; // the last 24h in 24 hourly bins, whatever the range
};

export type FleetPower = { from: number; to: number; drives: FleetPowerDrive[] };

// Activity estimates from the hourly pool rollup and maintenance spans. Wake counts belong to this drive.
export type DriveIoProcess = {
	key: string; // 'i:<identity id>' or 'n:<process name>'
	name: string;
	identity_id: number | null;
	active_seconds: number;
	reads: number;
	writes: number;
	sessions: number;
	wakes: number;
	last_seen: number | null;
	bins: number[]; // active seconds per bin
};

export type DriveIo = {
	pool: string | null;
	from: number;
	to: number;
	edges: number[];
	processes: DriveIoProcess[];
	others: { processes: number; active_seconds: number; wakes: number } | null;
	// file_events: the legacy session-span estimate; ebpf: occupied seconds; null: no captured activity.
	activity_measure: 'file_events' | 'ebpf' | 'mixed' | null;
};
