import { useEffect, useRef, useState } from 'react'
import type { DiskState, Tier } from '../api'
import { useTimeFormat, fmtTimestamp } from '../hooks/useTimeFormat'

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

function windowLabel(minutes: number): string {
  if (minutes < 60) return `Last ${minutes}m`
  return `Last ${minutes / 60}h`
}

function getTicks(windowMinutes: number, windowStart: number, hour12: boolean): { pct: number; label: string }[] {
  let intervalMins: number
  if      (windowMinutes <= 30)   intervalMins = 5
  else if (windowMinutes <= 120)  intervalMins = 30
  else if (windowMinutes <= 360)  intervalMins = 60
  else                            intervalMins = 360

  const count = windowMinutes / intervalMins
  return Array.from({ length: count + 1 }, (_, i) => ({
    pct:   (i / count) * 100,
    label: fmtTimestamp(windowStart + (i / count) * windowMinutes * 60, hour12),
  }))
}

type Props = {
  states:         DiskState[]
  wakes?:         number[]   // unix timestamps of wake events to overlay as red markers
  windowMinutes?: number
}

export function StateTimeline({ states, wakes = [], windowMinutes = 1440 }: Props) {
  const { hour12 }  = useTimeFormat()
  const now         = Math.floor(Date.now() / 1000)
  const windowSpan  = windowMinutes * 60
  const windowStart = now - windowSpan

  // Track the SVG's rendered CSS width so we can guarantee a 1 CSS-pixel minimum
  // for segment rectangles (viewBox is 100 units wide, so minW = 100/cssWidth).
  const svgRef = useRef<SVGSVGElement>(null)
  const [minW, setMinW] = useState(0.5)
  useEffect(() => {
    const el = svgRef.current
    if (!el) return
    const measure = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) setMinW(100 / w)
    }
    measure()
    const obs = new ResizeObserver(measure)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const segments = buildSegments(states, windowStart, now)
  const ticks    = getTicks(windowMinutes, windowStart, hour12)

  const visibleWakes = wakes
    .filter(ts => ts > windowStart && ts <= now)
    .map(ts => ({ ts, x: ((ts - windowStart) / windowSpan) * 100 }))

  return (
    <div className="timeline">
      <div className="timeline-heading">{windowLabel(windowMinutes)}</div>
      <svg ref={svgRef} viewBox="0 0 100 20" preserveAspectRatio="none" height={20}>
        <rect x="0" y="0" width="100" height="20" fill="var(--color-timeline-bg)" />
        {segments.map((seg, i) => {
          const x = ((seg.start - windowStart) / windowSpan) * 100
          const w = ((seg.end   - seg.start)   / windowSpan) * 100
          return (
            <rect
              key={i}
              x={x} y="0" width={Math.max(w, minW)} height="20"
              fill={TIER_COLOR[seg.tier]}
              data-tooltip-id="sw-timeline-tip"
              data-tooltip-content={`${seg.raw_state} · ${fmtTimestamp(seg.start, hour12)} – ${fmtTimestamp(seg.end, hour12)}`}
            />
          )
        })}
        {/* Wake event markers — 1.5 CSS-px wide regardless of SVG scaling */}
        {visibleWakes.map(({ ts, x }, i) => (
          <line
            key={i}
            x1={x} y1="0" x2={x} y2="20"
            stroke="var(--color-wake)"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
            opacity="0.9"
            data-tooltip-id="sw-timeline-tip"
            data-tooltip-content={`Wake · ${fmtTimestamp(ts, hour12)}`}
          />
        ))}
        {/* Tick dividers — 1 CSS-px wide */}
        {ticks.slice(1, -1).map(t => (
          <line key={t.pct} x1={t.pct} y1="0" x2={t.pct} y2="20"
            stroke="var(--color-bg)" strokeWidth="1" vectorEffect="non-scaling-stroke" opacity="0.7" />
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
