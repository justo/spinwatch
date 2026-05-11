// Build wake attributions from raw probe events.
//
// Given the events that the probe captured within a ±window of a wake time,
// group them by (process_name, container_id, container_name) and emit one
// WakeAttribution per group with write_count + earliest/latest timestamps +
// a confidence rating based on how close the last write was to the wake.

import type { ProbeEvent } from './probe-client'
import type { WakeAttribution } from '../db'

// attributionConfidence rates how likely a process caused a wake based on
// when its last write occurred relative to the wake time. Mirrors the Go
// daemon's attributionConfidence so historical data stays comparable.
//
//   high    — last write was ≤ 2s before the wake
//   medium  — last write was within (2s, window] before the wake
//   low     — last write was AFTER the wake (likely a response to spinup)
//   unknown — anything else (write older than window)
export function attributionConfidence(
  lastWriteUnix: number,
  wakeAtUnix: number,
  windowSeconds: number,
): WakeAttribution['confidence'] {
  const delta = wakeAtUnix - lastWriteUnix  // positive = write before wake
  if (delta < 0)                     return 'low'
  if (delta <= 2)                    return 'high'
  if (delta <= windowSeconds)        return 'medium'
  return 'unknown'
}

// buildAttributions groups events by (process, container_id, container_name)
// and produces one WakeAttribution per group. Returns [] when events is empty.
//
// The pool argument is stamped on every attribution row so query-side joins
// stay cheap (no need to walk pool_memberships at read time).
export function buildAttributions(
  events: ProbeEvent[],
  wakeAt: Date,
  windowSeconds: number,
  pool: string | null,
): WakeAttribution[] {
  if (events.length === 0) return []

  type Agg = {
    process_name: string
    container_id: string
    container_name: string
    pid: number
    writeCount: number
    firstUnix: number
    lastUnix: number
  }
  const groups = new Map<string, Agg>()

  for (const e of events) {
    const cid   = e.container_id   ?? ''
    const cname = e.container_name ?? ''
    const key   = `${e.process}\x1f${cid}\x1f${cname}`
    const tsUnix = Math.floor(new Date(e.at).getTime() / 1000)

    const existing = groups.get(key)
    if (existing) {
      existing.writeCount++
      if (tsUnix < existing.firstUnix) existing.firstUnix = tsUnix
      if (tsUnix > existing.lastUnix)  existing.lastUnix  = tsUnix
    } else {
      groups.set(key, {
        process_name: e.process,
        container_id: cid,
        container_name: cname,
        pid: e.pid,
        writeCount: 1,
        firstUnix: tsUnix,
        lastUnix:  tsUnix,
      })
    }
  }

  const wakeUnix = Math.floor(wakeAt.getTime() / 1000)
  const attrs: WakeAttribution[] = []
  for (const g of groups.values()) {
    attrs.push({
      process_name:   g.process_name,
      pid:            g.pid || null,
      container_id:   g.container_id   || null,
      container_name: g.container_name || null,
      pool:           pool,
      write_count:    g.writeCount,
      first_write_at: g.firstUnix,
      last_write_at:  g.lastUnix,
      confidence:     attributionConfidence(g.lastUnix, wakeUnix, windowSeconds),
    })
  }
  return attrs
}
