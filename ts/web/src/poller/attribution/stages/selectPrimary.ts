// Stage 5 — selectPrimary.
//
// The terminal stage. Today it is a pass-through: the poll loop still picks the
// primary waker for the SSE payload (loop.ts:wakeStreamPayload). When provenance
// lands (#56) this stage will mark the primary attribution with is_primary so
// the choice is persisted rather than recomputed at read time.

import type { WakeAttribution } from '../../../db'
import type { PipelineContext } from '../pipeline'

export function selectPrimary(attrs: WakeAttribution[], _ctx: PipelineContext): WakeAttribution[] {
  return attrs
}
