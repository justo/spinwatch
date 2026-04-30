import type { DiskState, Tier } from '../api'

const TIER_COLOR: Record<Tier, string> = {
  spinning:  'var(--color-spinning)',
  low_power: 'var(--color-low-power)',
  sleep:     'var(--color-sleep)',
}

type Segment = { start: number; end: number; tier: Tier; raw_state: string }

function buildSegments(states: DiskState[], windowStart: number, now: number): Segment[] {
  if (states.length === 0) return []
  const sorted = [...states].sort((a, b) => a.recorded_at - b.recorded_at)
  const segments: Segment[] = []
  for (let i = 0; i < sorted.length; i++) {
    const segStart = sorted[i].recorded_at
    const segEnd   = i + 1 < sorted.length ? sorted[i + 1].recorded_at : now
    if (segEnd <= windowStart) continue
    segments.push({
      start:     Math.max(segStart, windowStart),
      end:       Math.min(segEnd, now),
      tier:      sorted[i].tier,
      raw_state: sorted[i].raw_state,
    })
  }
  return segments
}

function fmtTime(ts: number) {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

function windowLabel(minutes: number): string {
  if (minutes < 60) return `Last ${minutes}m`
  return `Last ${minutes / 60}h`
}

function getTicks(windowMinutes: number, windowStart: number): { pct: number; label: string }[] {
  // Pick a tick interval that gives 3–5 evenly-spaced ticks
  let intervalMins: number
  if      (windowMinutes <= 30)   intervalMins = 5
  else if (windowMinutes <= 120)  intervalMins = 30
  else if (windowMinutes <= 360)  intervalMins = 60
  else                            intervalMins = 360

  const count = windowMinutes / intervalMins
  return Array.from({ length: count + 1 }, (_, i) => ({
    pct:   (i / count) * 100,
    label: fmtTime(windowStart + (i / count) * windowMinutes * 60),
  }))
}

type Props = {
  states:        DiskState[]
  windowMinutes?: number
}

export function StateTimeline({ states, windowMinutes = 1440 }: Props) {
  const now         = Math.floor(Date.now() / 1000)
  const windowSpan  = windowMinutes * 60
  const windowStart = now - windowSpan

  const segments = buildSegments(states, windowStart, now)
  const ticks    = getTicks(windowMinutes, windowStart)

  return (
    <div className="timeline">
      <div className="timeline-heading">{windowLabel(windowMinutes)}</div>
      <svg viewBox="0 0 100 20" preserveAspectRatio="none" height={20}>
        <rect x="0" y="0" width="100" height="20" fill="var(--color-timeline-bg)" />
        {segments.map((seg, i) => {
          const x = ((seg.start - windowStart) / windowSpan) * 100
          const w = ((seg.end   - seg.start)   / windowSpan) * 100
          return (
            <rect
              key={i}
              x={x} y="0" width={Math.max(w, 0.3)} height="20"
              fill={TIER_COLOR[seg.tier]}
              data-tooltip-id="sw-timeline-tip"
              data-tooltip-content={`${seg.raw_state} · ${fmtTime(seg.start)} – ${fmtTime(seg.end)}`}
            />
          )
        })}
        {ticks.slice(1, -1).map(t => (
          <line key={t.pct} x1={t.pct} y1="0" x2={t.pct} y2="20"
            stroke="var(--color-bg)" strokeWidth="0.4" opacity="0.7" />
        ))}
      </svg>
      <div className="timeline-axis">
        {ticks.map(t => (
          <span key={t.pct} style={{ left: `${t.pct}%` }}>{t.label}</span>
        ))}
      </div>
    </div>
  )
}
