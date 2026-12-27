// Power states, and the registry the UI renders them from.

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
	// The probe could not determine a power mode (#204/#211/#212). A raw state
	// like any other so it flows through the pipeline unchanged, but it is a
	// statement about our knowledge, not about the drive.
	| 'UNREADABLE'
	// A non-ATA drive (SAS, a RAID logical disk) whose power state the probe
	// does not read at all (#356). A known property of the drive, not a fault.
	| 'UNSUPPORTED'
	| 'UNKNOWN'
	| `UNKNOWN 0x${string}`;

// A drive's power band, as the UI speaks about it:
//   spinning   = full RPM (ACTIVE / IDLE_A / IDLE_B)
//   low_power  = reduced RPM (IDLE_C / STANDBY_Y — EPC drives only)
//   sleep      = spun down (STANDBY / STANDBY_Z / SLEEP)
//
// `unreadable` is not a power level. It is the honest answer when the probe
// could not determine one, and exists so "we don't know" never has to be
// reported as a level we do know (#204).
//
// `unsupported` is not a power level either: the probe never asked (#356).
export type Tier = 'spinning' | 'low_power' | 'sleep' | 'unreadable' | 'unsupported';

// How a drive is attached, from sysfs (#356). Only `ata` drives have a power state.
export type Transport = 'ata' | 'scsi' | 'nvme' | 'unknown';

export type PowerMgmt = 'apm' | 'epc' | 'both' | 'unknown';

// Power states are registry-driven so the set can grow as the probe distinguishes
// finer levels — code treats a state as an opaque key, never a closed union.
export type TimelinePowerState = string; // a POWER_STATES key

export interface PowerStateDef {
	key: string; // stable identifier, e.g. 'active'
	label: string; // legend/UI text, e.g. 'ACTIVE'
	brief?: string; // tooltip detail, e.g. 'spun up · active I/O'
	order: number; // activity rank (higher = more active); drives pool aggregation + legend order
	asleep?: boolean; // counts toward the "asleep %" stat
}

// Seed set — what we can distinguish today. Add an entry (plus a palette colour
// in the frontend) to surface a new level; bands/lanes/tracks/stats need no change.
export const POWER_STATES: PowerStateDef[] = [
	// "ACTIVE" is what the poller folds smartctl's "ACTIVE or IDLE" (ATA 0xFF)
	// into, and 0xFF means the drive declined to separate the two. The brief says
	// so rather than claiming I/O we never measured.
	{ key: 'active', label: 'ACTIVE', brief: 'spun up · I/O not distinguishable', order: 5 },
	{ key: 'idle', label: 'IDLE', brief: 'spun up · EPC idle tier', order: 4 },
	// EPC Idle_C: platters slowed, heads unloaded. Roughly half the draw of a
	// full-speed idle and still several times standby, so it is its own level
	// rather than a shade of either. Not asleep — nothing spun down, and no
	// spin-up is owed on the way out.
	{ key: 'idle_c', label: 'IDLE_C', brief: 'reduced RPM · heads unloaded', order: 3 },
	{ key: 'standby', label: 'STANDBY', brief: 'spun down · motor stopped', order: 2, asleep: true },
	// ATA SLEEP, not a deeper standby: no EPC timer reaches it, and the drive
	// stops answering the interface until a bus reset. In practice STANDBY is
	// the floor a drive gets to on its own.
	{ key: 'sleep', label: 'SLEEP', brief: 'interface off · needs a reset to wake', order: 1, asleep: true },
	// Present, but its power state could not be read (#204/#211/#212): the
	// device would not open, answered without a power mode, or the query timed
	// out. Distinct from `unknown` — that one means SpinWatch was not watching,
	// this one means it was watching and the drive would not say.
	//
	// `asleep` is deliberately absent: an unreadable drive is not known to be
	// asleep *or* awake, and either claim would be the guess this state exists
	// to stop making.
	{ key: 'unreadable', label: 'UNREADABLE', brief: 'drive present · state could not be read', order: 0 },
	// A non-ATA drive (#356). Like `unreadable`, never asleep and never awake;
	// unlike it, nothing went wrong — SpinWatch does not read SAS power states
	// until that can be validated (#355).
	{ key: 'unsupported', label: 'NOT SUPPORTED', brief: 'SAS/Other · power state not read yet', order: 0 },
	{ key: 'unknown', label: 'NO DATA', brief: 'monitoring agent offline', order: 0 },
];

export const POWER_STATE_BY_KEY: Record<string, PowerStateDef> = Object.fromEntries(POWER_STATES.map(s => [s.key, s]));

export const UNKNOWN_STATE = 'unknown'; // the uncovered / no-data fallback key

export const UNREADABLE_STATE = 'unreadable'; // present, but state could not be read

export const UNSUPPORTED_STATE = 'unsupported'; // a non-ATA drive whose state is never read (#356)

// isUnreadable reports whether a state means "we could not tell".
//
// Callers use this wherever a positive claim would otherwise be made from a
// non-observation: firing a wake, counting asleep time, or colouring a band.
export function isUnreadable(state: string | null | undefined): boolean {
	return (state ?? '').toLowerCase() === UNREADABLE_STATE;
}

// isUnsupported reports whether a state means "never asked" (#356). Every
// place that refuses a claim on isUnreadable must refuse it here too.
export function isUnsupported(state: string | null | undefined): boolean {
	return (state ?? '').toLowerCase() === UNSUPPORTED_STATE;
}

// Generic estimates only: a model's curated mapping takes precedence.
export const DEFAULT_POWER_TIERS = {
	ACTIVE: 'spinning',
	IDLE: 'spinning',
	IDLE_A: 'spinning',
	IDLE_B: 'spinning',
	IDLE_C: 'low_power',
	STANDBY: 'sleep',
	// Reduced RPM on every drive we have a datasheet for (#761).
	STANDBY_Y: 'low_power',
	STANDBY_Z: 'sleep',
	SLEEP: 'sleep',
} as const satisfies Partial<Record<RawPowerState, Tier>>;

export function defaultPowerTier(raw: string): Tier | undefined {
	return Object.hasOwn(DEFAULT_POWER_TIERS, raw)
		? DEFAULT_POWER_TIERS[raw as keyof typeof DEFAULT_POWER_TIERS]
		: undefined;
}

export function normalizeRawPowerState(raw: string): RawPowerState {
	const upper = raw.trim().toUpperCase();
	if (upper === 'ACTIVE OR IDLE') return 'ACTIVE';
	if (defaultPowerTier(upper) || ['UNREADABLE', 'UNSUPPORTED', 'UNKNOWN'].includes(upper))
		return upper as RawPowerState;
	const hex = /^UNKNOWN 0X([0-9A-F]{2})$/.exec(upper);
	return hex ? `UNKNOWN 0x${hex[1]!.toLowerCase()}` : 'UNKNOWN';
}

// The stored tier is also the alert verdict; raw text only refines its label.
export function rawToTimelineState(raw: string, tier?: Tier): TimelinePowerState {
	// Monitoring was switched off; the stored unreadable tier is not a drive-read failure.
	if (raw === 'UNMONITORED') return UNKNOWN_STATE;
	const state = normalizeRawPowerState(raw);
	if (state === 'UNSUPPORTED') return UNSUPPORTED_STATE;
	if (state === 'UNREADABLE' || state.startsWith('UNKNOWN')) {
		return state === 'UNKNOWN' && raw !== 'UNKNOWN' && tier === undefined ? UNKNOWN_STATE : UNREADABLE_STATE;
	}
	switch (tier ?? defaultPowerTier(state)) {
		case 'spinning':
			return state === 'ACTIVE' ? 'active' : 'idle';
		case 'low_power':
			return 'idle_c';
		case 'sleep':
			return state === 'SLEEP' ? 'sleep' : 'standby';
		case 'unsupported':
			return UNSUPPORTED_STATE;
		case 'unreadable':
			return UNREADABLE_STATE;
		default:
			return UNKNOWN_STATE;
	}
}
