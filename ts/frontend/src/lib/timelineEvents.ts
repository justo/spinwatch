import type { PowerState } from './powerStates'
import { SEGMENTS } from './powerStates'

// A run-length-encoded stretch of one power state. `start` is the index of the
// first segment in the run, `len` the number of segments it spans. Built from a
// bucketized series so the event log and the timeline bar agree segment-for-segment.
export interface TimelineEvent {
  start: number
  len: number
  state: PowerState
}

/** Run-length-encode a bucketized series into discrete state events (chronological). */
export function buildEvents(series: PowerState[]): TimelineEvent[] {
  const events: TimelineEvent[] = []
  if (series.length === 0) return events
  let cur = series[0]
  let start = 0
  for (let i = 1; i <= series.length; i++) {
    if (i === series.length || series[i] !== cur) {
      events.push({ start, len: i - start, state: cur })
      if (i < series.length) {
        cur = series[i]
        start = i
      }
    }
  }
  return events
}

/**
 * Wall-clock time (unix seconds) of the left edge of segment `seg` within the
 * [windowStart, now] span. Used to stamp each event row with when it began.
 */
export function segmentToTime(
  seg: number,
  windowStart: number,
  now: number,
  segments = SEGMENTS,
): number {
  const segDur = (now - windowStart) / segments
  return windowStart + seg * segDur
}

/** Format a run length (in segments) as a compact duration: "42m", "3h", "3h05m". */
export function fmtSegDuration(
  segs: number,
  windowStart: number,
  now: number,
  segments = SEGMENTS,
): string {
  const segDur = (now - windowStart) / segments
  const mins = Math.round((segs * segDur) / 60)
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}m`
}
