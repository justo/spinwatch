// Timeline-facing shapes, all in epoch ms (#13).

import type { TimelinePowerState } from './power';

// One contiguous power-state run for a drive. endedAt null = ongoing (→ now).
export interface TimelineSegment {
	startedAt: number; // epoch ms
	endedAt: number | null; // epoch ms; null = still in this state
	state: TimelinePowerState;
}

// The scheduled TrueNAS task an activity started on (#236): it began within a
// few minutes of the task's cron firing. A match, not proof the task ran (#237).
export interface ScheduledMatch {
	kind: string; // scrub | snapshot | cloudsync | cloud_backup | rsync | replication | cron
	taskId: number;
	name: string;
	schedule: string; // human phrase, e.g. "Sundays 00:00"
	firedAt: number; // epoch ms
	/** Middleware recorded the task running at the time of the activity. */
	running?: true;
}

export function scheduledLabel(task: Pick<ScheduledMatch, 'kind' | 'name' | 'running'>): string {
	return task.running && task.kind === 'replication' ? `During TrueNAS Replication · ${task.name}` : task.name;
}

// A continuous IO-attribution session (#84) as a process-track bar. Pool-grained.
export interface TimelineProcessEvent {
	wakePending?: 'power' | 'evidence';
	wakeEventIds?: number[];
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
	endedAt: number; // Last observed I/O in epoch ms, even when the session can still grow.
	activeSeconds: number;
	readCount: number;
	writeCount: number;
	open: boolean;
	/**
	 * This session is what spun the pool up: the wake's primary attribution shares
	 * its identity and overlaps its span. Served by the API (`woke_disk`), which
	 * derives it in the read model — wakes and sessions are written independently, so
	 * nothing links them at write time. Optional: absent on responses from an older
	 * web build, and false is the honest answer when continuous attribution is off.
	 */
	wokeDisk?: boolean;
	scheduled?: ScheduledMatch | null;
	/** Drawn from the wake's attribution, as no session carried it — `id` is then an attribution id. */
	fromWake?: boolean;
	wakeSource?: ActorSource;
	/** Physical read misses from wakes carried by a logical session. */
	wakeReadMissCount?: number;
	/** Primary wake evidence on a standalone wake or a session. Session counts always remain calls. */
	wakeEvidence?: { source: ActorSource; confidence: 'high' | 'medium' | 'low' | 'unknown'; detail: string | null }[];
}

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
	scheduled?: ScheduledMatch | null;
}

// ZFS maintenance rendered as a bar. Deliberately NOT a TimelineProcessEvent
// with empty fields: maintenance has no pid, comm, cgroup, container or
// dataset, and giving it a synthetic identity would mean minting an
// attribution_identities row from facts nobody captured.
export interface TimelineMaintenanceEvent extends TimelineBarBase {
	kind: 'maintenance';
	operation: string; // scrub | resilver | rebuild | trim | initialize | expand
}

// Wake causes with no process behind them, as `wake_attributions.source` names them.
export const CAUSE_SOURCES = ['zfs', 'txg', 'journal'] as const;
export type PossibleCause = {
	source: 'journal' | 'zfs';
	name: string;
	detail: string;
	confidence: 'medium' | 'low';
	// A schedule match alone has no observed cause record to link to.
	schedule_only?: true;
};

export type CauseSource = (typeof CAUSE_SOURCES)[number];

// Wake causes that name a process: an eBPF read miss, a writer the probe verified in the
// flushing TXG, and a writer matched by activity timing on the pool.
// The flush itself stays a `txg` cause.
export const ACTOR_SOURCES = ['disk_read', 'txg_writer', 'txg_candidate'] as const;
export type ActorSource = (typeof ACTOR_SOURCES)[number];
export const isActorSource = (source: string | null | undefined): source is ActorSource =>
	(ACTOR_SOURCES as readonly string[]).includes(source ?? '');
export const isTxgWriterSource = (source: string | null | undefined): boolean =>
	source === 'txg_writer' || source === 'txg_candidate';

// Whether a wake could have hidden this actor: its capture was unavailable, a writer stood behind
// a generic flush, or the wake named the other kind of writer (tracing on or off).
export const hidesActor = (wake: { status?: string | null; source: string | null }, actor: string): boolean =>
	wake.status === 'unavailable' ||
	(isTxgWriterSource(actor) && wake.source !== actor && (wake.source === 'txg' || isTxgWriterSource(wake.source)));

// A wake cause with no process behind it (a txg flush, a journal line, ZFS work
// a probe saw no span for), drawn from the wake's primary attribution.
export interface TimelineCauseEvent extends TimelineBarBase {
	wakeEventIds?: number[];
	kind: 'cause';
	source: CauseSource;
	name: string; // as recorded, e.g. "ZFS txg sync"; with `source`, the cause page's key
	detail: string | null;
	confidence: 'high' | 'medium' | 'low' | 'unknown';
	possibleCause?: PossibleCause | null;
}

// A bar on the activity lane. Discriminated on `kind`; a process bar carries none.
export type TimelineBar = TimelineProcessEvent | TimelineMaintenanceEvent | TimelineCauseEvent;

export function isMaintenanceBar(bar: TimelineBar): bar is TimelineMaintenanceEvent {
	return (bar as TimelineMaintenanceEvent).kind === 'maintenance';
}

export function isCauseBar(bar: TimelineBar): bar is TimelineCauseEvent {
	return (bar as TimelineCauseEvent).kind === 'cause';
}

export function isProcessBar(bar: TimelineBar): bar is TimelineProcessEvent {
	return !isMaintenanceBar(bar) && !isCauseBar(bar);
}

// A verified writer's write_count is TXG commit-hook hits, not file writes.
const isTxgCommitBar = (bar: TimelineProcessEvent) => !!bar.fromWake && bar.wakeSource === 'txg_writer';
export const fileWrites = (bar: TimelineProcessEvent): number => (isTxgCommitBar(bar) ? 0 : bar.writeCount);
export const txgCommits = (bar: TimelineProcessEvent): number => (isTxgCommitBar(bar) ? bar.writeCount : 0);

// What a process bar's read and write counts are: ZFS file-system calls, a likely writer's write calls
// (reads uncounted), reads that missed ARC, or a verified writer's TXG commits.
export type BarCountUnit = 'calls' | 'write_calls' | 'read_misses' | 'txg_commits';
export function barCountUnit(bar: TimelineProcessEvent): BarCountUnit {
	if (!bar.fromWake) return 'calls';
	if (bar.wakeSource === 'disk_read') return 'read_misses';
	return bar.wakeSource === 'txg_writer' ? 'txg_commits' : 'write_calls';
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

// The name this operation's wakes are recorded under, and so the key its page
// is addressed by. Written by the server's `zfsAttributionLabel`.
export function zfsCauseName(operation: string): string {
	return `ZFS ${operation}`;
}

// GET /api/timeline/states (#462). Times are epoch seconds; `t` and coverage are
// offsets from the tile's `from`. `start` and `s` index `states`.
export interface StatesTileDisk {
	start: number | null;
	t: number[];
	s: number[];
	truncated: boolean;
}

export interface StatesTile {
	from: number;
	coverage: [number, number][];
	disks: Record<string, StatesTileDisk>;
}

// One recorded wake: the drives of a pool that spun up together.
export interface TimelineWake {
	id: number;
	woken_at: number;
	pool: string | null;
	disk_ids: number[];
}

export interface TimelineStatesResponse {
	epoch: string;
	now: number;
	settled_to: number;
	tile: number;
	states: string[];
	tiles: StatesTile[];
}
