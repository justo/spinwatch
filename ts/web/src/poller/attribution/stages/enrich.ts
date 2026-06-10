// Stage 2 — enrich.
//
// Gives each event its best available identity. Every event starts with its raw
// identity (process + container); registered enrichers may replace it with
// something more useful (e.g. a script name behind a generic `python`). The
// first enricher to fire wins, and its name is recorded as enrichmentSource for
// provenance.
//
// Enrichers live in ../enrichers and are registered there — adding one never
// touches this stage.

import type { NormalizedEvent, EnrichedEvent, PipelineContext } from '../pipeline'
import { enrichers } from '../enrichers'

export function enrich(events: NormalizedEvent[], ctx: PipelineContext): EnrichedEvent[] {
  return events.map(e => {
    const base: EnrichedEvent = {
      ...e,
      identity: {
        process:       e.process,
        containerId:   e.containerId,
        containerName: e.containerName,
      },
      enrichmentSource: null,
    }
    for (const enricher of enrichers) {
      const identity = enricher.apply(base, ctx)
      if (identity) {
        return { ...base, identity, enrichmentSource: enricher.name }
      }
    }
    return base
  })
}
