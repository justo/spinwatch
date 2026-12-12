// The identity stages an eBPF actor goes through before persistence:
//
//   normalize → enrich → group
//
// Each lives in its own file under ./stages and transforms one typed shape into
// the next. `captureActor` (./ebpf.ts) runs them for every captured process.

import type { IdentityFields } from '../../db/identities';

// Read-only: stages return new values rather than mutating this.
export type PipelineContext = {
	wakeAt: Date;
	windowSeconds: number;
	pool: string | null;
};

// One captured actor, in the probe's field names. All optional fields are best-effort.
export type RawEvent = {
	process: string;
	pid: number;
	container_id?: string;
	container_name?: string;
	path: string;
	op?: 'read' | 'write';
	at: string;
	command_line?: string;
	executable?: string;
	parent_pid?: number;
	parent_process?: string;
	user_id?: number;
	cgroup_path?: string;
	runtime?: string;
	container_image?: string;
	compose_project?: string;
	compose_service?: string;
};

// The lingua franca the rest of the pipeline speaks. rawProcess preserves the
// captured comm before any enrichment.
export type NormalizedEvent = {
	process: string;
	rawProcess: string;
	pid: number;
	containerId: string;
	containerName: string;
	path: string;
	op: 'read' | 'write';
	atUnix: number;
	dataset: string | null;
	// Enrichment signals from the probe (#53); '' / null when unavailable.
	commandLine: string;
	executable: string;
	parentPid: number;
	parentProcess: string;
	userId: number | null;
	runtime: string;
	// Canonicalised (#176); '' when unreadable. For a systemd service this is
	// `/system.slice/<unit>.service`.
	cgroupPath: string;
	// Container context (#172); '' when not a container, or when the container
	// was not started by compose.
	containerImage: string;
	composeProject: string;
	composeService: string;
};

// The "who" an event is attributed to; enrichers may replace it with something
// more useful than the raw process name.
export type Identity = {
	process: string;
	containerId: string;
	containerName: string;
};

// enrichmentSource is null when the raw identity was kept. knownCause is the
// KB program id (#78), orthogonal to identity — a program may be recognised
// without renaming anything.
export type EnrichedEvent = NormalizedEvent & {
	identity: Identity;
	enrichmentSource: string | null;
	knownCause: string | null;
};

// Every event sharing one identity and dataset within the wake window, aggregated (#56).
export type AttributionGroup = {
	process_name: string;
	rawProcess: string;
	container_id: string;
	container_name: string;
	pid: number;
	dataset: string | null;
	readCount: number;
	writeCount: number;
	firstUnix: number;
	lastUnix: number;
	enrichmentSource: string | null;
	knownCause: string | null;
	// The captured facts behind this group, snapshotted from its first event, so
	// persistence can resolve it to a row in attribution_identities (#78). Every
	// event in a group shares an identity by construction; only `samplePath`
	// varies within one, and it is stored as a representative, not a claim.
	identity: IdentityFields;
};
