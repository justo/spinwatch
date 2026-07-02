// Stage 5 — selectPrimary.
//
// Marks the single most likely cause of the wake with is_primary. The drive was
// asleep, so the identity that touched it first is the most likely waker;
// post-wake responders (low confidence) are excluded. Ties break by highest
// score. Exported so the poll loop can re-run it across the merged file + ZFS
// attributions (the primary must be chosen over all sources, not per-source).

import type { WakeAttribution } from '../../../db'
import type { PipelineContext } from '../pipeline'

export function selectPrimary(attrs: WakeAttribution[], _ctx?: PipelineContext): WakeAttribution[] {
  let primaryIdx = -1
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i]!
    if (a.confidence === 'low') continue
    if (primaryIdx === -1) {
      primaryIdx = i
      continue
    }
    const best = attrs[primaryIdx]!
    if (
      a.first_event_at < best.first_event_at ||
      (a.first_event_at === best.first_event_at && (a.score ?? 0) > (best.score ?? 0))
    ) {
      primaryIdx = i
    }
  }
  return attrs.map((a, i) => ({ ...a, is_primary: i === primaryIdx }))
}
