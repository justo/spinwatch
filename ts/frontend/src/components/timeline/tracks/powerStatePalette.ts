// Registry-driven palette + window stats for the power track. Every value is
// keyed by a POWER_STATES key (never a hardcoded union): adding a level upstream
// means adding one entry here for colour, and stats keep working untouched
// because they read the registry's `asleep` flag rather than naming states.
// Colours are ported from the design exploration's panel-data.jsx STATES ramp.
import { POWER_STATE_BY_KEY, UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelinePowerState, TimelineSegment } from '@spinwatch/shared'
import type { TimeWindow } from '../lib/timeWindow'

export interface StateStyle {
  fill: string   // band background colour
  text: string   // legible label colour over the (dark) band
}

// Neutral fallback so a newly-registered state still renders — just unstyled —
// until a colour is chosen for it. paletteFor never throws or blanks.
export const FALLBACK_STYLE: StateStyle = { fill: '#1B2740', text: '#8FA0C4' }

// fill ← STATES[key].color, text ← STATE_TEXT[key] from panel-data.jsx.
const STATE_STYLES: Record<string, StateStyle> = {
  active:  { fill: '#7CE7FF', text: '#7CE7FF' },
  idle:    { fill: '#3F8FB0', text: '#7FD3E8' },
  standby: { fill: '#5C7A9A', text: '#9AADD0' },
  sleep:   { fill: '#2A3A5C', text: '#7E92BC' },
  unknown: { fill: '#151E30', text: '#6E84B0' },
}

export function paletteFor(state: TimelinePowerState): StateStyle {
  return STATE_STYLES[state] ?? FALLBACK_STYLE
}

// 45° cyan hairline hatch over deep navy — the "no monitoring data" fill.
export const NODATA_HATCH =
  'repeating-linear-gradient(45deg, rgba(124,231,255,0.16) 0, rgba(124,231,255,0.16) 1px, transparent 1px, transparent 4px), #0C1426'

// Muted diagonal weave for the not-yet-loaded region left of loadedStart.
export const SKELETON_HATCH =
  'repeating-linear-gradient(45deg, rgba(110,132,176,0.10) 0, rgba(110,132,176,0.10) 6px, rgba(110,132,176,0.04) 6px, rgba(110,132,176,0.04) 12px)'

// ── Window stats — derived from the registry, never from named states ──

export const isAsleep = (s: TimelinePowerState): boolean => POWER_STATE_BY_KEY[s]?.asleep === true
// "Awake" = a known, non-asleep state that isn't the no-data fallback.
export const isAwake = (s: TimelinePowerState): boolean =>
  s !== UNKNOWN_STATE && POWER_STATE_BY_KEY[s] !== undefined && !isAsleep(s)

export interface WindowStats {
  asleepPct: number   // % of *evidenced* time spent asleep (unknown excluded)
  wakes: number       // awake runs entered from sleep/unknown/window-start
}

// Clip segments to the window (ongoing → now) and derive asleep% + wake count.
// asleep% excludes UNKNOWN coverage from the denominator — we have no evidence
// during downtime, so it shouldn't dilute the asleep ratio.
export function windowStats(
  segments: TimelineSegment[],
  window: TimeWindow,
  now: number,
): WindowStats {
  const { start, end } = window
  const ordered = [...segments].sort((a, b) => a.startedAt - b.startedAt)
  let asleepMs = 0
  let unknownMs = 0
  const states: TimelinePowerState[] = []
  for (const s of ordered) {
    const e = s.endedAt ?? now
    const a = Math.max(s.startedAt, start)
    const b = Math.min(e, end)
    if (b <= a) continue
    const dur = b - a
    if (isAsleep(s.state)) asleepMs += dur
    if (s.state === UNKNOWN_STATE) unknownMs += dur
    states.push(s.state)
  }
  const denom = Math.max(1, end - start - unknownMs)
  const wakes = states.filter((st, i) => isAwake(st) && (i === 0 || !isAwake(states[i - 1]))).length
  return { asleepPct: Math.round((asleepMs / denom) * 100), wakes }
}

// Fleet-wide asleep % across many drives' segment lists, weighted by evidenced
// time (UNKNOWN excluded from the denominator, as in windowStats). Returns null
// when there's no evidence in the window. Powers the dashboard/timeline stat-pill
// that used to read the old bucketized pool grid.
export function fleetAsleepPct(lists: TimelineSegment[][], window: TimeWindow, now: number): number | null {
  const { start, end } = window
  let asleepMs = 0
  let evidencedMs = 0
  for (const segments of lists) {
    for (const s of segments) {
      if (s.state === UNKNOWN_STATE) continue
      const e = s.endedAt ?? now
      const a = Math.max(s.startedAt, start)
      const b = Math.min(e, end)
      if (b <= a) continue
      evidencedMs += b - a
      if (isAsleep(s.state)) asleepMs += b - a
    }
  }
  return evidencedMs === 0 ? null : Math.round((asleepMs / evidencedMs) * 100)
}
