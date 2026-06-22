import type { TimeWindow } from './timeWindow'

export interface SparkBar { x: number; w: number; h: number }  // h normalized 0..1

// Activity intensity sparkline: bucket the window into ~bucketPx columns and
// measure how many process sessions overlap each bucket (concurrency), normalized
// to the busiest bucket so the row scales to its own range. Bounded by width, not
// data density. Empty buckets are dropped. Pure → unit-tested without a DOM.
export function sparkBars(
  events: { startedAt: number; endedAt: number | null }[],
  window: TimeWindow,
  width: number,
  now: number,
  bucketPx = 3,
): SparkBar[] {
  const w = Math.max(1, Math.floor(width))
  const cols = Math.max(1, Math.floor(w / bucketPx))
  const span = window.end - window.start
  if (span <= 0) return []

  const counts = new Array<number>(cols).fill(0)
  for (const e of events) {
    const end = e.endedAt ?? now
    if (end <= window.start || e.startedAt >= window.end) continue
    const a = Math.max(window.start, e.startedAt)
    const b = Math.min(window.end, end)
    const c0 = Math.min(cols - 1, Math.floor(((a - window.start) / span) * cols))
    const c1 = Math.min(cols - 1, Math.floor(((b - window.start) / span) * cols))
    for (let c = c0; c <= c1; c++) counts[c]++
  }

  const max = Math.max(1, ...counts)
  const colW = w / cols
  const bars: SparkBar[] = []
  for (let c = 0; c < cols; c++) {
    if (counts[c] > 0) bars.push({ x: c * colW, w: colW, h: counts[c] / max })
  }
  return bars
}
