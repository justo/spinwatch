// Wake attribution turns the events the probe captured around a wake into a
// ranked, explainable list of "who touched the drive", as an ordered chain of
// pure, individually-testable stages:
//
//   normalize → enrich → scope → group → score → selectPrimary
//
// Each lives in its own file under ./stages and transforms one typed shape into
// the next. runPipeline is the only place that knows the order, so inserting a
// stage (a future applyRules between enrich and group, #54) is a one-line
// change with no ripple.

import type { ProbeEvent } from '../probe-client';
import type { WakeAttribution } from '../../db';
import type { IdentityFields } from '../../db/identities';

import { normalize } from './stages/normalize';
import { enrich } from './stages/enrich';
import { scope } from './stages/scope';
import { group } from './stages/group';
import { score } from './stages/score';
import { selectPrimary } from './stages/selectPrimary';

// Read-only: stages return new values rather than mutating this.
export type PipelineContext = {
	wakeAt: Date;
	windowSeconds: number;
	pool: string | null;
	// Events within this many seconds before the wake score 'high'. Defaults to
	// the legacy hardcoded 2 when omitted.
	highThresholdSeconds?: number;
	mountTable?: Record<string, string>; // mountpoint → dataset, from the probe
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
	// Distinct wall-clock seconds with a read / a write (#646), so PID fan-out and
	// syscall rate never add up past elapsed time.
	readSeconds: number;
	writeSeconds: number;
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

// The seconds behind readSeconds/writeSeconds, kept for the sessionizer's per-pool dedupe.
export type TimedGroup = AttributionGroup & { readAt: Set<number>; writeAt: Set<number> };

// The stage order is the contract; keep it in step with the module doc above.
export function runPipeline(events: ProbeEvent[], ctx: PipelineContext): WakeAttribution[] {
	const normalized = normalize(events, ctx);
	const enriched = enrich(normalized, ctx);
	const scoped = scope(enriched, ctx);
	const grouped = group(scoped, ctx);
	const scored = score(grouped, ctx);
	return selectPrimary(scored, ctx);
}
