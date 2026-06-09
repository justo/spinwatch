// Public entry point for wake attribution.
//
// buildAttributions keeps the signature the poll loop has always called, so
// loop.ts is untouched: it assembles the per-wake context and runs the staged
// pipeline (see ./pipeline). The pipeline internals, stages, and helpers are
// re-exported for tests and for the issues building on this foundation.

import type { ProbeEvent } from '../probe-client'
import type { WakeAttribution } from '../../db'
import { runPipeline } from './pipeline'

export function buildAttributions(
  events: ProbeEvent[],
  wakeAt: Date,
  windowSeconds: number,
  pool: string | null,
): WakeAttribution[] {
  if (events.length === 0) return []
  return runPipeline(events, { wakeAt, windowSeconds, pool })
}

export { attributionConfidence } from './stages/score'
export type {
  PipelineContext,
  NormalizedEvent,
  EnrichedEvent,
  Identity,
  AttributionGroup,
} from './pipeline'
export { runPipeline } from './pipeline'
