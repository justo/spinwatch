// Timeline-facing shapes, all in epoch ms (#13).

import type { TimelinePowerState } from './power';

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

// The scheduled TrueNAS task an activity started on (#236): it began within a
// few minutes of the task's cron firing. A match, not proof the task ran (#237).
export interface ScheduledMatch {
	kind: string; // scrub | snapshot | cloudsync | cloud_backup | rsync | replication | cron
	taskId: number;
	name: string;
	schedule: string; // human phrase, e.g. "Sundays 00:00"
	firedAt: number; // epoch ms
}

// The middleware job behind an activity, and who started it (#237).
export type JobInitiator = 'middleware' | 'shell' | 'user' | 'api' | 'unknown';

export interface JobMatch {
	method: string;
	description: string;
	initiator: JobInitiator;
	user: string | null;
	startedAt: number; // epoch ms
	finishedAt: number | null; // epoch ms
}

// How a job's initiator reads to a person. A null-credential job is middleware
// acting on its own, which for these tasks is a schedule firing.
export function jobInitiatorLabel(job: JobMatch, scheduled: boolean): string {
	switch (job.initiator) {
		case 'middleware':
			return scheduled ? 'Run by TrueNAS on its schedule' : 'Run by TrueNAS';
		case 'shell':
			return job.user ? `Started from the NAS shell as ${job.user}` : 'Started from the NAS shell';
		case 'user':
			return `Started by ${job.user ?? 'a signed-in user'}`;
		case 'api':
			return `Started by ${job.user ? `${job.user}'s` : 'an'} API key`;
		default:
			return 'Started by an unrecognised caller';
	}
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
	scheduled?: ScheduledMatch | null;
	job?: JobMatch | null;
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
	job?: JobMatch | null;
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

// The name this operation's wakes are recorded under, and so the key its page
// is addressed by. Written by the server's `zfsAttributionLabel`.
export function zfsCauseName(operation: string): string {
	return `ZFS ${operation}`;
}
