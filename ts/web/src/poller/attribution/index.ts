// Public entry point for wake attribution.
//
// buildAttributions keeps the signature the poll loop has always called (plus an
// optional opts bag for the multi-signal scoring inputs), so older call sites
// and tests are unaffected: it assembles the per-wake context and runs the
// staged pipeline (see ./pipeline). Internals are re-exported for tests and the
// issues building on this foundation.

import type { ProbeEvent } from '../probe-client';
import type { WakeAttribution } from '../../db';
import { runPipeline } from './pipeline';

export type AttributionOptions = {
	highThresholdSeconds?: number;
	mountTable?: Record<string, string>;
};

export function buildAttributions(
	events: ProbeEvent[],
	wakeAt: Date,
	windowSeconds: number,
	pool: string | null,
	opts: AttributionOptions = {},
): WakeAttribution[] {
	// Null-tolerant: a probe that predates the nil-slice fix answers `null` here.
	if (!events || events.length === 0) return [];
	return runPipeline(events, {
		wakeAt,
		windowSeconds,
		pool,
		highThresholdSeconds: opts.highThresholdSeconds,
		mountTable: opts.mountTable,
	});
}

export { attributionConfidence } from './stages/score';
export { selectPrimary } from './stages/selectPrimary';
export type {
	PipelineContext,
	NormalizedEvent,
	EnrichedEvent,
	Identity,
	AttributionGroup,
} from './pipeline';
export { runPipeline } from './pipeline';
