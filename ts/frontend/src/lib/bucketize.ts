import type { DiskState } from '../api'
import { type PowerState, tierToPowerState, SEGMENTS } from './powerStates'

const RANK: Record<PowerState, number> = { awake: 3, lowpower: 2, asleep: 1, nodata: 0 }

/**
 * Resample event-based DiskState[] into a fixed-length PowerState array spanning
 * [windowStart, now]. Each segment takes the state in effect at its midpoint
 * (carry-forward). Segments before the first known state are 'nodata'.
 */
export function bucketizeStates(
  states: DiskState[],
  windowStart: number,
  now: number,
  segments = SEGMENTS,
): PowerState[] {
  const out: PowerState[] = new Array(segments).fill('nodata')
  if (states.length === 0) return out

  const sorted = [...states].sort((a, b) => a.recorded_at - b.recorded_at)
  const segDur = (now - windowStart) / segments

  let ptr = 0
  for (let i = 0; i < segments; i++) {
    const t = windowStart + (i + 0.5) * segDur
    while (ptr + 1 < sorted.length && sorted[ptr + 1].recorded_at <= t) ptr++
    const cur = sorted[ptr]
    out[i] = cur.recorded_at > t ? 'nodata' : tierToPowerState(cur.tier)
  }
  return out
}

/** Combine per-drive series into a pool series: highest activity wins per segment. */
export function aggregatePool(seriesList: PowerState[][], segments = SEGMENTS): PowerState[] {
  const out: PowerState[] = new Array(segments).fill('nodata')
  for (let i = 0; i < segments; i++) {
    let best: PowerState = 'nodata'
    for (const s of seriesList) {
      const st = s[i] ?? 'nodata'
      if (RANK[st] > RANK[best]) best = st
    }
    out[i] = best
  }
  return out
}

export interface SeriesStats {
  asleepPct: number
  wakes: number
}

/** Asleep percentage and wake count (transitions into 'awake') for a series. */
export function calcStats(series: PowerState[]): SeriesStats {
  if (series.length === 0) return { asleepPct: 0, wakes: 0 }
  const asleep = series.filter(s => s === 'asleep').length
  let wakes = series[0] === 'awake' ? 1 : 0
  for (let i = 1; i < series.length; i++) {
    if (series[i] === 'awake' && series[i - 1] !== 'awake') wakes++
  }
  return { asleepPct: Math.round((asleep / series.length) * 100), wakes }
}

/** Map a unix timestamp (seconds) to a segment index within [windowStart, now], or null if outside. */
export function timeToSegment(ts: number, windowStart: number, now: number, segments = SEGMENTS): number | null {
  if (ts < windowStart || ts > now) return null
  const idx = Math.floor(((ts - windowStart) / (now - windowStart)) * segments)
  return Math.max(0, Math.min(idx, segments - 1))
}
