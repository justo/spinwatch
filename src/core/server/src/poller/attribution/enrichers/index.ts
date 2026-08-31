// An Enricher inspects one enriched event and returns a better identity than
// the raw process name, or null to pass. The enrich stage tries each in order,
// stops at the first hit, and records that enricher's `name` as the event's
// enrichmentSource.
//
// Adding one is a file in this directory plus an entry below and a unit test —
// no stage or driver edits.

import type { EnrichedEvent, Identity, PipelineContext } from '../pipeline';
import { genericNameEnricher } from './genericName';
import { containerFallbackEnricher } from './containerFallback';

export type Enricher = {
	name: string;
	apply: (event: EnrichedEvent, ctx: PipelineContext) => Identity | null;
};

// Precedence order: a more specific identity (a script name from the command
// line) is preferred over the broader container fallback.
export const enrichers: Enricher[] = [genericNameEnricher, containerFallbackEnricher];
