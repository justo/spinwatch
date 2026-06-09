// Build wake attributions from raw probe events.
//
// Given the events that the probe captured within a ±window of a wake time,
// group them by (process_name, container_id, container_name) and emit one
// WakeAttribution per group with read/write counts + earliest/latest event
// timestamps + a confidence rating based on how close the last event was to
// the wake.

import type { ProbeEvent } from './probe-client'
import type { WakeAttribution } from '../db'

// attributionConfidence rates how likely a process caused a wake based on
// when its last event occurred relative to the wake time. Thresholds are
// unchanged from the original write-only model so historical data stays
// comparable.
//
//   high    — last event was ≤ 2s before the wake
//   medium  — last event was within (2s, window] before the wake
//   low     — last event was AFTER the wake (likely a response to spinup)
//   unknown — anything else (event older than window)
export function attributionConfidence(
  lastEventUnix: number,
  wakeAtUnix: number,
  windowSeconds: number,
): WakeAttribution['confidence'] {
  const delta = wakeAtUnix - lastEventUnix  // positive = event before wake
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
    readCount: number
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
    // Events from probes that predate op tagging count as writes — the only
    // op they could observe.
    const isRead = e.op === 'read'

    const existing = groups.get(key)
    if (existing) {
      if (isRead) existing.readCount++
      else        existing.writeCount++
      if (tsUnix < existing.firstUnix) existing.firstUnix = tsUnix
      if (tsUnix > existing.lastUnix)  existing.lastUnix  = tsUnix
    } else {
      groups.set(key, {
        process_name: e.process,
        container_id: cid,
        container_name: cname,
        pid: e.pid,
        readCount:  isRead ? 1 : 0,
        writeCount: isRead ? 0 : 1,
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
      read_count:     g.readCount,
      write_count:    g.writeCount,
      first_event_at: g.firstUnix,
      last_event_at:  g.lastUnix,
      confidence:     attributionConfidence(g.lastUnix, wakeUnix, windowSeconds),
    })
  }
  return attrs
}
