// Stage 4 — score.
//
// Derives each group's confidence from a multi-signal composite (#55): timing
// proximity to the wake, write activity, and whether the event's dataset matches
// the woken pool. The four labels and their meaning are preserved, and with
// default thresholds + timing-only signals the output reproduces the legacy
// attributionConfidence mapping (golden-tested).

import type { AttributionGroup, PipelineContext } from '../pipeline';
import type { WakeAttribution } from '../../../db';

// UNVALIDATED(#283): this threshold and the weights in `score` below were tuned
// to reproduce the legacy timing-only output, never measured against wakes with
// a known cause (#87). Being wrong names the wrong process, confidently.
const DEFAULT_HIGH_THRESHOLD = 2;

// attributionConfidence is the legacy timing-only mapping, kept as the baseline
// signal and exported for historical comparison.
//
//   high    — last event was ≤ highThreshold seconds before the wake
//   medium  — last event was within (highThreshold, window] before the wake
//   low     — last event was AFTER the wake (likely a response to spinup)
//   unknown — anything else (event older than window)
export function attributionConfidence(
	lastEventUnix: number,
	wakeAtUnix: number,
	windowSeconds: number,
	highThresholdSeconds: number = DEFAULT_HIGH_THRESHOLD,
): WakeAttribution['confidence'] {
	const delta = wakeAtUnix - lastEventUnix; // positive = event before wake
	if (delta < 0) return 'low';
	if (delta <= highThresholdSeconds) return 'high';
	if (delta <= windowSeconds) return 'medium';
	return 'unknown';
}

const TIMING_WEIGHT = 0.7;

// Timing share of compositeScore: 1 at the wake falling to 0 at the window edge.
function timingShare(deltaSeconds: number, windowSeconds: number): number {
	if (windowSeconds <= 0) return deltaSeconds === 0 ? 1 : 0;
	return Math.max(0, 1 - deltaSeconds / windowSeconds);
}

// compositeScore with write and dataset at zero, so it stays comparable to file
// scores (#299); a window straddling the wake scores from its first event.
export function causeScore(firstUnix: number, lastUnix: number, wakeUnix: number, windowSeconds: number): number {
	const seen = lastUnix <= wakeUnix ? lastUnix : firstUnix;
	if (seen > wakeUnix) return 0;
	return TIMING_WEIGHT * timingShare(wakeUnix - seen, windowSeconds);
}

// compositeScore is a 0..1 strength behind the label. Timing dominates (it is
// the legacy signal); write activity and a dataset match nudge it up. A post-
// wake event scores 0 so it can never outrank a real pre-wake cause.
export function compositeScore(g: AttributionGroup, ctx: PipelineContext): number {
	const wakeUnix = Math.floor(ctx.wakeAt.getTime() / 1000);
	const delta = wakeUnix - g.lastUnix;
	if (delta < 0) return 0;

	const timing = timingShare(delta, ctx.windowSeconds);
	const wrote = g.writeCount > 0 ? 1 : 0;
	const datasetMatch = g.dataset && ctx.pool && g.dataset.split('/')[0] === ctx.pool ? 1 : 0;

	// Weighted blend; timing carries most of the signal.
	const score = TIMING_WEIGHT * timing + 0.2 * wrote + 0.1 * datasetMatch;
	return Math.min(1, score);
}

export function score(groups: AttributionGroup[], ctx: PipelineContext): WakeAttribution[] {
	const wakeUnix = Math.floor(ctx.wakeAt.getTime() / 1000);
	const high = ctx.highThresholdSeconds ?? DEFAULT_HIGH_THRESHOLD;
	return groups.map(g => ({
		process_name: g.process_name,
		pid: g.pid || null,
		container_id: g.container_id || null,
		container_name: g.container_name || null,
		pool: ctx.pool,
		source: 'file' as const,
		read_count: g.readCount,
		write_count: g.writeCount,
		first_event_at: g.firstUnix,
		last_event_at: g.lastUnix,
		confidence: attributionConfidence(g.lastUnix, wakeUnix, ctx.windowSeconds, high),
		raw_process_name: g.rawProcess,
		enrichment_source: g.enrichmentSource,
		dataset: g.dataset,
		score: compositeScore(g, ctx),
		is_primary: false,
		identity: g.identity,
	}));
}
