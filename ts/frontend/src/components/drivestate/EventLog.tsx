import { useMemo } from 'react'
import type { PowerState } from '../../lib/powerStates'
import { SEGMENTS } from '../../lib/powerStates'
import { type TimelineEvent, segmentToTime, fmtSegDuration } from '../../lib/timelineEvents'
import { timeToSegment } from '../../lib/bucketize'
import { useTimeFormat } from '../../hooks/useTimeFormat'
import type { WakeEvent } from '../../api'
import { usePalette } from './context'

const NODATA_HATCH = [
  'repeating-linear-gradient(45deg, rgba(42,58,96,0.55) 0, rgba(42,58,96,0.55) 1px, transparent 1px, transparent 3px)',
  '#0C1426',
].join(', ')

// Label + descriptive note for each state, shown in the event row.
const EVENT_META: Record<PowerState, { label: string; note: string }> = {
  awake: { label: 'WAKE', note: 'spun up — active I/O' },
  lowpower: { label: 'LOW POWER', note: 'idle · low-power standby' },
  asleep: { label: 'SPIN DOWN', note: 'spun down · standby' },
  nodata: { label: 'NO DATA', note: 'monitoring agent offline' },
}

interface EventLogProps {
  events: TimelineEvent[]
  wakeEvents: WakeEvent[]
  windowStart: number
  now: number
  segments?: number
}

// The scrollable per-drive event log: every state transition (newest first) with
// a wall-clock timestamp, duration, and — for wakes — the attributed process.
export function EventLog({
  events,
  wakeEvents,
  windowStart,
  now,
  segments = SEGMENTS,
}: EventLogProps) {
  const palette = usePalette()
  const { hour12 } = useTimeFormat()

  // Map each wake event to the segment it landed in, so awake runs can pick up
  // the process that woke them. Built once per wakeEvents list.
  const wakesBySegment = useMemo(() => {
    const m = new Map<number, WakeEvent>()
    for (const ev of wakeEvents) {
      const seg = timeToSegment(ev.woken_at, windowStart, now, segments)
      if (seg === null) continue
      // Prefer the first event that actually carries an attribution.
      const existing = m.get(seg)
      if (!existing || (!existing.waker_process && ev.waker_process)) m.set(seg, ev)
    }
    return m
  }, [wakeEvents, windowStart, now, segments])

  const wakeAt = (start: number, len: number): WakeEvent | null => {
    for (let s = start; s < start + len; s++) {
      const w = wakesBySegment.get(s)
      if (w) return w
    }
    return null
  }

  const wakeCount = events.filter((e) => e.state === 'awake').length
  const ordered = [...events].reverse() // newest first

  return (
    <div className="tlx-events">
      <div className="tlx-events-head">
        <span className="eyebrow">EVENT LOG</span>
        <span className="tlx-events-meta">
          {events.length} events · {wakeCount} wakes · last 24h
        </span>
      </div>
      <div className="tlx-events-body">
        {ordered.length === 0 && (
          <div className="tlx-ev tlx-ev--empty">no recorded state changes in this window</div>
        )}
        {ordered.map((ev, i) => {
          const meta = EVENT_META[ev.state]
          const ts = segmentToTime(ev.start, windowStart, now, segments)
          const d = new Date(ts * 1000)
          const day = d.toLocaleDateString([], { month: 'short', day: '2-digit' })
          const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12 })
          const labelColor =
            ev.state === 'nodata'
              ? 'var(--fg-3)'
              : ev.state === 'asleep'
                ? 'var(--tier-asleep-ink)'
                : palette[ev.state].color
          const swatchBg =
            ev.state === 'nodata'
              ? NODATA_HATCH
              : ev.state === 'asleep'
                ? 'var(--tier-asleep)'
                : palette[ev.state].color
          const wake = ev.state === 'awake' ? wakeAt(ev.start, ev.len) : null

          return (
            <div key={ev.start} className="tlx-ev">
              <span className="tlx-ev-time">
                {day} <span className="tlx-ev-clock">{clock}</span>
                {i === 0 && <span className="tlx-ev-now">now</span>}
              </span>
              <span className="tlx-ev-swatch" style={{ background: swatchBg }} />
              <span className="tlx-ev-label" style={{ color: labelColor }}>
                {meta.label}
              </span>
              <span className="tlx-ev-dur">
                {fmtSegDuration(ev.len, windowStart, now, segments)}
              </span>
              <span className="tlx-ev-attr">
                {ev.state === 'awake' ? (
                  wake && wake.waker_process ? (
                    <>
                      <span className="tlx-ev-proc">{wake.waker_process}</span>
                      {wake.container_name && (
                        <span className="tlx-ev-cmd">{wake.container_name}</span>
                      )}
                      {wake.waker_pid != null && (
                        <span className="tlx-ev-cmd">#{wake.waker_pid}</span>
                      )}
                    </>
                  ) : (
                    <span className="tlx-ev-unknown">? unknown wake · process not identified</span>
                  )
                ) : (
                  <span className="tlx-ev-cmd">{meta.note}</span>
                )}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
