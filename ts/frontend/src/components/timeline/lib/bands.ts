import type { TimelineSegment, TimelinePowerState } from '@spinwatch/shared'
import type { TimeWindow } from './timeWindow'

export interface Band { x: number; w: number; state: TimelinePowerState }

// Rasterize to integer pixel columns and run-length-encode, so the band count
// is bounded by width (not data density) — a busy disk costs the same as a quiet
// one. Sub-pixel segments are sampled at the column midpoint, which is invisible
// at that zoom anyway. Pure, so the quantization is unit-tested without a DOM.
export function quantizeBands(
  segments: TimelineSegment[],
  window: TimeWindow,
  width: number,
  now: number,
): Band[] {
  const w = Math.max(1, Math.floor(width))
  const { start, end } = window
  const span = end - start

  const stateAtCol = (c: number): TimelinePowerState => {
    const t = start + ((c + 0.5) / w) * span
    for (const s of segments) {
      const e = s.endedAt ?? now
      if (t >= s.startedAt && t < e) return s.state
    }
    return 'unknown'
  }

  const bands: Band[] = []
  let runStart = 0
  let runState = stateAtCol(0)
  for (let c = 1; c < w; c++) {
    const st = stateAtCol(c)
    if (st !== runState) {
      bands.push({ x: runStart, w: c - runStart, state: runState })
      runStart = c
      runState = st
    }
  }
  bands.push({ x: runStart, w: w - runStart, state: runState })
  return bands
}
