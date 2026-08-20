// Attribution pipeline — types and driver.
//
// Wake attribution turns the raw events the probe captured around a wake into a
// ranked, explainable list of "who touched the drive". It runs as an ordered
// chain of pure, individually-testable stages:
//
//   normalize → enrich → group → score → selectPrimary
//
// Each stage lives in its own file under ./stages and transforms one typed
// shape into the next. The driver below is the only place that knows the order,
// so inserting a stage (e.g. a future applyRules between enrich and group, #54)
// is a one-line change with no ripple.

import type { ProbeEvent } from '../probe-client';
import type { WakeAttribution } from '../../db';
import type { IdentityFields } from '../../db/identities';

import { normalize } from './stages/normalize';
import { enrich } from './stages/enrich';
import { group } from './stages/group';
import { score } from './stages/score';
import { selectPrimary } from './stages/selectPrimary';

// PipelineContext carries the per-wake facts every stage may need. It is
// read-only — stages return new values rather than mutating it.
export type PipelineContext = {
	wakeAt: Date;
	windowSeconds: number;
	pool: string | null;
	// Confidence: events within this many seconds before the wake score 'high'.
	// Defaults to 2 (the legacy hardcoded value) when omitted.
	highThresholdSeconds?: number;
	// mountpoint → dataset table from the probe, for path→dataset resolution.
	mountTable?: Record<string, string>;
};

// NormalizedEvent is a probe event with its fields cleaned and typed: container
// ids defaulted to '', op resolved, timestamp reduced to unix seconds, path
// mapped to its ZFS dataset. This is the lingua franca the rest of the pipeline
// speaks. rawProcess preserves the captured comm before any enrichment.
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
	// The process's cgroup, canonicalised (#176); '' when the probe could not
	// read it. For a systemd service this is `/system.slice/<unit>.service`.
	cgroupPath: string;
	// Container context (#172); '' when not a container, or when the container
	// was not started by compose.
	containerImage: string;
	composeProject: string;
	composeService: string;
};

// Identity is the "who" an event is attributed to. Enrichers may replace it with
// something more useful than the raw process name (see ./enrichers).
export type Identity = {
	process: string;
	containerId: string;
	containerName: string;
};

// EnrichedEvent is a normalized event plus its resolved identity and a record of
// which enricher (if any) produced it. enrichmentSource is null when the raw
// identity was kept.
//
// knownCause is the knowledge-base program id (#78) recognised for this event,
// null when nothing matched. It is orthogonal to identity: a program may be
// recognised without renaming anything.
export type EnrichedEvent = NormalizedEvent & {
	identity: Identity;
	enrichmentSource: string | null;
	knownCause: string | null;
};

// AttributionGroup aggregates every event sharing one identity within the wake
// window: read/write tallies and the first/last time that identity was seen,
// plus the provenance carried from enrichment (#56).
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

// runPipeline threads events through every stage in order and returns the scored
// attributions. The stage order is the contract; keep it in sync with the module
// doc-comment above.
export function runPipeline(events: ProbeEvent[], ctx: PipelineContext): WakeAttribution[] {
	const normalized = normalize(events, ctx);
	const enriched = enrich(normalized, ctx);
	const grouped = group(enriched, ctx);
	const scored = score(grouped, ctx);
	return selectPrimary(scored, ctx);
}
