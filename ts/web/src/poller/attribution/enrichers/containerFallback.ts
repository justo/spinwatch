// Container-fallback enricher (#68).
//
// When there's no usable process identity (empty or "unknown" comm, e.g. a host
// process seen across a PID namespace) but the event carries a container name,
// attribute the wake to the container — it's the most meaningful identity we have.

import type { Enricher } from './index'
import type { Identity, EnrichedEvent } from '../pipeline'

function unusable(name: string): boolean {
  return name === '' || name === 'unknown'
}

export const containerFallbackEnricher: Enricher = {
  name: 'container',
  apply(event: EnrichedEvent): Identity | null {
    if (!unusable(event.process) || event.containerName === '') return null
    return { ...event.identity, process: event.containerName }
  },
}
