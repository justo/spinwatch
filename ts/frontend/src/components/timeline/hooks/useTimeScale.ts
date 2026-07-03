import { useMemo } from 'react'
import { makeScale, overscanWindow, type TimeScale, type TimeWindow } from '../lib/timeWindow'

// Fraction of the visible span rendered beyond each edge. The scroll layer is
// (1 + 2·OVERSCAN)× the viewport width and sits at translateX(-offsetPx), so a
// transform-based pan/zoom slides pre-rendered content into view instead of
// blank space until the committed window re-renders.
export const OVERSCAN = 0.5

export interface OverscanScale {
  /** Maps epoch-ms across the overscanned window to layer pixels. */
  scale: TimeScale
  /** Full width of the scroll layer (viewport width + overscan on both sides). */
  layerWidth: number
  /** Layer offset: the visible window starts at this x within the layer. */
  offsetPx: number
}

// Build the rendering scale for a visible window measured at `width` px.
export function useTimeScale(window: TimeWindow, width: number): OverscanScale {
  // Key on the window's primitive bounds, not its object identity, so an
  // equal-valued window from a new render doesn't rebuild the scale.
  const { start, end } = window
  return useMemo(() => {
    const layerWidth = width * (1 + 2 * OVERSCAN)
    return {
      scale: makeScale(overscanWindow({ start, end }, OVERSCAN), layerWidth),
      layerWidth,
      offsetPx: width * OVERSCAN,
    }
  }, [start, end, width])
}
