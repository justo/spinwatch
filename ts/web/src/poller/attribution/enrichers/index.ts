// Enricher registry.
//
// An Enricher inspects one enriched event and, if it recognises a better
// identity than the raw process name, returns it. Returning null passes. The
// enrich stage tries each in order and stops at the first hit, recording the
// enricher's `name` as the event's enrichmentSource.
//
// Adding an enricher is a file in this directory plus one entry in the array
// below and a unit test — no stage or driver edits. The array order is the
// precedence order. Empty for now; populated in #68.

import type { EnrichedEvent, Identity, PipelineContext } from '../pipeline'

export type Enricher = {
  name: string
  apply: (event: EnrichedEvent, ctx: PipelineContext) => Identity | null
}

export const enrichers: Enricher[] = []
