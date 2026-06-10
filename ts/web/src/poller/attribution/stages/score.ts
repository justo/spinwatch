// Stage 4 — score.
//
// Assigns each group a confidence label based on how close its last event was to
// the wake, and projects groups into the persisted WakeAttribution shape.
//
// The scoring is timing-only today; #55 replaces attributionConfidence with a
// configurable multi-signal model without changing this stage's signature.

import type { AttributionGroup, PipelineContext } from '../pipeline'
import type { WakeAttribution } from '../../../db'

// attributionConfidence rates how likely an identity caused a wake based on when
// its last event occurred relative to the wake time.
//
//   high    — last event was ≤ 2s before the wake
//   medium  — last event was within (2s, window] before the wake
//   low      — last event was AFTER the wake (likely a response to spinup)
//   unknown — anything else (event older than window)
export function attributionConfidence(
  lastEventUnix: number,
  wakeAtUnix: number,
  windowSeconds: number,
): WakeAttribution['confidence'] {
  const delta = wakeAtUnix - lastEventUnix  // positive = event before wake
  if (delta < 0)              return 'low'
  if (delta <= 2)             return 'high'
  if (delta <= windowSeconds) return 'medium'
  return 'unknown'
}

export function score(groups: AttributionGroup[], ctx: PipelineContext): WakeAttribution[] {
  const wakeUnix = Math.floor(ctx.wakeAt.getTime() / 1000)
  return groups.map(g => ({
    process_name:   g.process_name,
    pid:            g.pid || null,
    container_id:   g.container_id   || null,
    container_name: g.container_name || null,
    pool:           ctx.pool,
    source:         'file' as const,
    read_count:     g.readCount,
    write_count:    g.writeCount,
    first_event_at: g.firstUnix,
    last_event_at:  g.lastUnix,
    confidence:     attributionConfidence(g.lastUnix, wakeUnix, ctx.windowSeconds),
  }))
}
