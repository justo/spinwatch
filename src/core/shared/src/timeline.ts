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
	/** Which capture recorded a session; absent on wake bars. */
	captureKind?: 'fanotify' | 'ebpf_activity';
	open: boolean;
	/**
	 * This session is what spun the pool up: the wake's primary attribution shares
	 * its identity and overlaps its span. Served by the API (`woke_disk`), which
	 * derives it in the read model — the two capture paths write independently, so
	 * nothing links them at write time. Optional: absent on responses from an older
	 * web build, and false is the honest answer when continuous attribution is off.
	 */
	wokeDisk?: boolean;
	scheduled?: ScheduledMatch | null;
	/** Drawn from the wake's attribution, as no session carried it — `id` is then an attribution id. */
	fromWake?: boolean;
	wakeSource?: ActorSource;
	/** The wake's evidence as recorded on its attribution, e.g. the TXG a verified writer was in. */
	wakeDetail?: string | null;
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
export type CauseSource = (typeof CAUSE_SOURCES)[number];

// Wake causes that name a process: a fanotify file op, an eBPF read miss, a writer the
// probe verified in the flushing TXG, and a likely writer seen writing to the pool before
// that flush (unverified). The flush itself stays a `txg` cause.
export const ACTOR_SOURCES = ['file', 'disk_read', 'txg_writer', 'txg_candidate'] as const;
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
	kind: 'cause';
	source: CauseSource;
	name: string; // as recorded, e.g. "ZFS txg sync"; with `source`, the cause page's key
	detail: string | null;
	confidence: 'high' | 'medium' | 'low' | 'unknown';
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

// What a process bar's read and write counts are: fanotify file events with back-to-back repeats merged,
// eBPF ZFS file-system calls, a likely writer's write calls (reads uncounted), eBPF reads that missed ARC,
// or a verified writer's TXG commits.
export type BarCountUnit = 'file_events' | 'calls' | 'write_calls' | 'read_misses' | 'txg_commits';
export function barCountUnit(bar: TimelineProcessEvent): BarCountUnit {
	if (!bar.fromWake) return bar.captureKind === 'ebpf_activity' ? 'calls' : 'file_events';
	if (bar.wakeSource === 'disk_read') return 'read_misses';
	if (bar.wakeSource === 'txg_writer') return 'txg_commits';
	return bar.wakeSource === 'txg_candidate' ? 'write_calls' : 'file_events';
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

export interface TimelineStatesResponse {
	epoch: string;
	now: number;
	settled_to: number;
	tile: number;
	states: string[];
	tiles: StatesTile[];
}
