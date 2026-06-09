// Stage 1 — normalize.
//
// Cleans raw probe events into the pipeline's internal NormalizedEvent shape:
// container fields defaulted to '', op resolved, timestamp reduced to unix
// seconds. No grouping or judgement happens here.

import type { ProbeEvent } from '../../probe-client'
import type { NormalizedEvent, PipelineContext } from '../pipeline'

export function normalize(events: ProbeEvent[], _ctx: PipelineContext): NormalizedEvent[] {
  return events.map(e => ({
    process:       e.process,
    pid:           e.pid,
    containerId:   e.container_id   ?? '',
    containerName: e.container_name ?? '',
    path:          e.path,
    // Events from probes that predate op tagging count as writes — the only op
    // they could observe.
    op:            e.op === 'read' ? 'read' : 'write',
    atUnix:        Math.floor(new Date(e.at).getTime() / 1000),
  }))
}
