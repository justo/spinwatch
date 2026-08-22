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
	// The probe could not determine a power mode (#204/#211/#212). A raw state
	// like any other so it flows through the pipeline unchanged, but it is a
	// statement about our knowledge, not about the drive.
	| 'UNREADABLE'
	| 'UNKNOWN';

// User-facing 3-tier power abstraction. Maps to physical reality:
//   spinning   = full RPM (ACTIVE / IDLE_A / IDLE_B)
//   low_power  = reduced RPM (IDLE_C — EPC drives only)
//   sleep      = spun down (any STANDBY / SLEEP variant)
// A drive's power band. `unreadable` is not a power level: it is the honest
// answer when the probe could not determine one, and it exists so that
// "we don't know" never has to be reported as a level we do know (#204).
export type Tier = 'spinning' | 'low_power' | 'sleep' | 'unreadable';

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
// An alert is either rule-derived (raised/cleared automatically by the alerts
// engine) or raised imperatively from code; both share this one shape and the
// same storage.
export type AlertSeverity = 'critical' | 'warn' | 'info';

export type Alert = {
	id: number;
	key: string; // stable dedup key, e.g. 'topology_change:tank'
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

// ── DriveTimelinePanel (#13) — timeline-facing types, epoch ms ──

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
	{ key: 'active', label: 'ACTIVE', brief: 'spun up · active I/O', order: 4 },
	{ key: 'idle', label: 'IDLE', brief: 'spinning · no I/O', order: 3 },
	{ key: 'standby', label: 'STANDBY', brief: 'heads parked · reduced power', order: 2, asleep: true },
	{ key: 'sleep', label: 'SLEEP', brief: 'spun down', order: 1, asleep: true },
	// Present, but its power state could not be read (#204/#211/#212): the
	// device would not open, answered without a power mode, or the query timed
	// out. Distinct from `unknown` — that one means SpinWatch was not watching,
	// this one means it was watching and the drive would not say.
	//
	// `asleep` is deliberately absent: an unreadable drive is not known to be
	// asleep *or* awake, and either claim would be the guess this state exists
	// to stop making.
	{ key: 'unreadable', label: 'UNREADABLE', brief: 'drive present · state could not be read', order: 0 },
	{ key: 'unknown', label: 'NO DATA', brief: 'monitoring agent offline', order: 0 },
];

export const POWER_STATE_BY_KEY: Record<string, PowerStateDef> = Object.fromEntries(POWER_STATES.map(s => [s.key, s]));

export const UNKNOWN_STATE = 'unknown'; // the uncovered / no-data fallback key
export const UNREADABLE_STATE = 'unreadable'; // present, but state could not be read

// isUnreadable reports whether a state means "we could not tell".
//
// Callers use this wherever a positive claim would otherwise be made from a
// non-observation: firing a wake, counting asleep time, or colouring a band.
export function isUnreadable(state: string | null | undefined): boolean {
	return (state ?? '').toLowerCase() === UNREADABLE_STATE;
}

// One contiguous power-state run for a drive. endedAt null = ongoing (→ now).
export interface TimelineSegment {
	startedAt: number; // epoch ms
	endedAt: number | null; // epoch ms; null = still in this state
	state: TimelinePowerState;
}

// A wake marker overlaid on the power track at a transition instant.
export interface TimelineWakeEvent {
	at: number; // epoch ms
	waker: string;
	confidence: 'high' | 'medium' | 'low';
}

// A continuous IO-attribution session (#84) as a process-track bar. Pool-grained.
export interface TimelineProcessEvent {
	id: number;
	pool: string;
	process: string;
	// The captured comm, when it differs from `process`. A knowledge-base program
	// may rename an identity for display (asyncio_loop → middlewared), and the UI
	// shows both so the name here still matches what `ps` reports on the host.
	rawProcess: string | null;
	// Recognised knowledge-base program id, or null when nothing matched (#78).
	knownCause: string | null;
	// The attribution identity behind this session (#78), which is what the detail
	// panel is keyed on (#171). Null for sessions written before identities
	// existed — those bars still render, they just have no depth to open.
	identityId: number | null;
	containerName: string | null;
	// Container context (#172). Null outside a container, and for a container
	// not managed by compose — see containerIdentityLabel below.
	containerImage: string | null;
	composeProject: string | null;
	composeService: string | null;
	dataset: string | null; // resolved ZFS dataset the session touched
	startedAt: number; // epoch ms
	endedAt: number | null; // epoch ms; null = live (open)
	activeSeconds: number;
	readCount: number;
	writeCount: number;
	open: boolean;
	/**
	 * This session is what spun the pool up: the wake's primary attribution shares
	 * its identity and overlaps its span. Served by the API (`woke_disk`), which
	 * derives it in the read model — the two capture paths write independently, so
	 * nothing links them at write time. Optional: absent on responses from an older
	 * web build, and false is the honest answer when continuous attribution is off.
	 */
	wokeDisk?: boolean;
}

// ── Container identity (#172) ────────────────────────────────────────────────

// The container fields a row may carry, in whatever shape the caller has them.
export interface ContainerIdentity {
	containerName?: string | null;
	composeProject?: string | null;
	composeService?: string | null;
}

// appNameFromProject turns a compose project into the app name a TrueNAS user
// recognises. Middleware runs `docker compose -p ix-<app_name>`, so the prefix
// is machinery — but only strip it when it is actually there, since a container
// from a hand-written compose file has a project of its own choosing.
//
// The first letter is upper-cased for display. Instance names are lower-case by
// convention ("immich", "plex-4k"); the exact strings stay available as the
// container name, which is what matches `docker ps`.
export function appNameFromProject(project: string): string {
	const name = project.startsWith('ix-') ? project.slice(3) : project;
	return name.charAt(0).toUpperCase() + name.slice(1);
}

// Last segment of a cgroup path — what systemctl calls the unit. Null when the
// path names no unit ('' or the root cgroup, where kernel threads live), so
// callers render a placeholder rather than a stray slash.
export function systemdUnitLabel(cgroupPath: string | null | undefined): string | null {
	const path = (cgroupPath ?? '').trim();
	if (path === '' || path === '/') return null;
	const last = path.slice(path.lastIndexOf('/') + 1);
	return last === '' ? null : last;
}

// containerIdentityLabel renders a container as the app it belongs to and its
// role within that app — "Immich / pgvecto" — which is the readable form of
// `ix-immich-pgvecto-1`.
//
// Falls back to the raw container name when compose labels are absent: a
// container started by `docker run` has no project, and neither does one seen
// by a probe too old to report the labels. Returns null when there is nothing
// to show, so callers can render their own placeholder.
export function containerIdentityLabel(c: ContainerIdentity): string | null {
	const project = c.composeProject ?? '';
	const service = c.composeService ?? '';
	if (project && service) return `${appNameFromProject(project)} / ${service}`;
	// A project with no service shouldn't happen — compose always sets both —
	// but half the answer still beats the container name.
	if (project) return appNameFromProject(project);
	return c.containerName || null;
}

// ── Timeline bars: process activity and ZFS maintenance (#210) ───────────────

// What every bar on the process track has in common, whatever produced it.
// Geometry (layout, clustering, lane packing) reads only these fields, so it
// never has to branch on the kind of work a bar represents.
export interface TimelineBarBase {
	id: number;
	pool: string;
	startedAt: number; // epoch ms
	endedAt: number | null; // epoch ms; null = still running
	open: boolean;
	wokeDisk?: boolean;
}

// ZFS maintenance rendered as a bar. Deliberately NOT a TimelineProcessEvent
// with empty fields: maintenance has no pid, comm, cgroup, container or
// dataset, and giving it a synthetic identity would mean minting an
// attribution_identities row from facts nobody captured.
export interface TimelineMaintenanceEvent extends TimelineBarBase {
	kind: 'maintenance';
	operation: string; // scrub | resilver | rebuild | trim | initialize | expand
}

// A bar on the process track, from either source. Discriminated on `kind`;
// TimelineProcessEvent is treated as the default so existing data needs no
// migration and no `kind` field on the wire.
export type TimelineBar = TimelineProcessEvent | TimelineMaintenanceEvent;

export function isMaintenanceBar(bar: TimelineBar): bar is TimelineMaintenanceEvent {
	return (bar as TimelineMaintenanceEvent).kind === 'maintenance';
}

// Human label for a maintenance operation. Falls back to the raw string so an
// operation added upstream still renders as itself rather than as "unknown".
const MAINTENANCE_LABELS: Record<string, string> = {
	scrub: 'scrub',
	resilver: 'resilver',
	rebuild: 'rebuild',
	trim: 'trim',
	initialize: 'initialize',
	expand: 'expansion',
};

export function maintenanceLabel(operation: string): string {
	return MAINTENANCE_LABELS[operation] ?? operation;
}

// ── ZFS vdev state (#209) ────────────────────────────────────────────────────

// How loudly a drive's ZFS state should read in the UI.
export type VdevSeverity = 'normal' | 'warning' | 'critical';

// vdevSeverity grades a zpool vdev state string.
//
// Decided on the state string alone — never on the READ/WRITE/CKSUM counters.
// Counters are noisy (a single transient error is not a failing drive) and ZFS
// already applies its own judgement before changing a state; second-guessing it
// would put SpinWatch in the business of diagnosing hardware, which it is not.
//
// '' and null are `normal`: a drive with no pool, a probe predating #209, and a
// pool whose status could not be read all arrive that way, and none of them are
// evidence of a problem. An *unrecognised* state is `warning` — zpool's
// vocabulary is stable but not closed, and a state we do not know is worth
// showing rather than silently treating as healthy.
export function vdevSeverity(state: string | null | undefined): VdevSeverity {
	if (!state) return 'normal';
	switch (state.toUpperCase()) {
		case 'ONLINE':
			return 'normal';
		case 'DEGRADED':
			return 'warning';
		case 'FAULTED':
		case 'UNAVAIL':
		case 'REMOVED':
		case 'OFFLINE':
			return 'critical';
		default:
			return 'warning';
	}
}

// What zpool reports about one drive, as the UI receives it.
export type VdevReadingView = {
	state?: string | null;
	note?: string | null;
	read?: number | null;
	write?: number | null;
	cksum?: number | null;
};

// vdevTooltip builds the hover text behind a drive's ZFS state pill: the raw
// state, zpool's own reason for it, and the error counters.
//
// Counters appear only when at least one is non-zero. A drive that faulted for a
// reason other than IO errors reads "0 0 0", and printing that invites the
// reading that nothing is wrong — the state string is the finding, the counters
// are corroboration when there is any.
export function vdevTooltip(v: VdevReadingView): string {
	const state = v.state ?? '';
	const parts = [`zpool: ${state}`];
	if (v.note) parts.push(v.note);
	const read = v.read ?? 0;
	const write = v.write ?? 0;
	const cksum = v.cksum ?? 0;
	if (read || write || cksum) parts.push(`read ${read} · write ${write} · cksum ${cksum}`);
	return parts.join(' — ');
}
