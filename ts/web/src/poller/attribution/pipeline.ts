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

import type { ProbeEvent } from '../probe-client'
import type { WakeAttribution } from '../../db'

import { normalize } from './stages/normalize'
import { enrich } from './stages/enrich'
import { group } from './stages/group'
import { score } from './stages/score'
import { selectPrimary } from './stages/selectPrimary'

// PipelineContext carries the per-wake facts every stage may need. It is
// read-only — stages return new values rather than mutating it.
export type PipelineContext = {
  wakeAt: Date
  windowSeconds: number
  pool: string | null
}

// NormalizedEvent is a probe event with its fields cleaned and typed: container
// ids defaulted to '', op resolved, timestamp reduced to unix seconds. This is
// the lingua franca the rest of the pipeline speaks.
export type NormalizedEvent = {
  process: string
  pid: number
  containerId: string
  containerName: string
  path: string
  op: 'read' | 'write'
  atUnix: number
}

// Identity is the "who" an event is attributed to. Enrichers may replace it with
// something more useful than the raw process name (see ./enrichers).
export type Identity = {
  process: string
  containerId: string
  containerName: string
}

// EnrichedEvent is a normalized event plus its resolved identity and a record of
// which enricher (if any) produced it. enrichmentSource is null when the raw
// identity was kept.
export type EnrichedEvent = NormalizedEvent & {
  identity: Identity
  enrichmentSource: string | null
}

// AttributionGroup aggregates every event sharing one identity within the wake
// window: read/write tallies and the first/last time that identity was seen.
export type AttributionGroup = {
  process_name: string
  container_id: string
  container_name: string
  pid: number
  readCount: number
  writeCount: number
  firstUnix: number
  lastUnix: number
  enrichmentSource: string | null
}

// runPipeline threads events through every stage in order and returns the scored
// attributions. The stage order is the contract; keep it in sync with the module
// doc-comment above.
export function runPipeline(events: ProbeEvent[], ctx: PipelineContext): WakeAttribution[] {
  const normalized = normalize(events, ctx)
  const enriched   = enrich(normalized, ctx)
  const grouped    = group(enriched, ctx)
  const scored     = score(grouped, ctx)
  return selectPrimary(scored, ctx)
}
