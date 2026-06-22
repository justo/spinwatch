import { useStore, selectView } from '../../../store'

// What a hover-reactive leaf sublayer needs: the synced crosshair time, and
// whether the cursor is physically over THIS track / panel vs. merely receiving
// the group-synced crosshair from a sibling. Driven by `hoverOrigin` (design §2.2).
export interface TimelineHover {
  time: number | null       // synced crosshair time; null when nobody hovers the group
  isCursorHere: boolean     // cursor physically over THIS track → primary, full effect
  isCursorInPanel: boolean  // cursor over this panel (maybe a sibling track) → medium
}

// Subscribes narrowly to the group view's hover primitives so it only ever lives
// in a thin leaf component — the memoized base geometry stays off this per-frame
// render path (design §2.2 perf contract). Each selector returns a primitive, so
// referential identity is stable and re-renders fire only on real changes.
export function useTimelineHover(group: string, panelId: string, trackId: string): TimelineHover {
  const time = useStore((s) => selectView(group)(s)?.hoverTime ?? null)
  const originPanel = useStore((s) => selectView(group)(s)?.hoverOrigin?.panel ?? null)
  const originTrack = useStore((s) => selectView(group)(s)?.hoverOrigin?.track ?? null)
  return {
    time,
    isCursorInPanel: originPanel === panelId,
    isCursorHere: originPanel === panelId && originTrack === trackId,
  }
}
