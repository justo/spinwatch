import { useEffect, useRef, useState } from 'react'
import type { DiskState, Tier } from '../api'
import { api } from '../api'
import { useTimeFormat, fmtTimestamp } from '../hooks/useTimeFormat'

const TIER_COLOR: Record<Tier | 'mixed', string> = {
  spinning: 'var(--tier-awake)',
  low_power: 'var(--tier-low-power)',
  sleep: 'var(--tier-asleep)',
  mixed: 'var(--color-mixed)',
}

export type Segment = { start: number; end: number; tier: Tier; raw_state: string }

export type CoverageSpan = { started_at: number; effective_end: number }

export function buildSegments(states: DiskState[], windowStart: number, now: number): Segment[] {
  if (states.length === 0) return []
  const sorted = [...states].sort((a, b) => a.recorded_at - b.recorded_at)
  const segments: Segment[] = []
  for (let i = 0; i < sorted.length; i++) {
    const segStart = sorted[i].recorded_at
    const segEnd = i + 1 < sorted.length ? sorted[i + 1].recorded_at : now
    if (segEnd <= windowStart) continue
    segments.push({
      start: Math.max(segStart, windowStart),
      end: Math.min(segEnd, now),
      tier: sorted[i].tier,
      raw_state: sorted[i].raw_state,
    })
  }
  return segments
}

// Clip each segment to the daemon's coverage sessions. Any sub-interval not
// covered by a session is real downtime and is dropped, leaving a visible gap
// (the timeline background shows through). Empty/undefined coverage is a no-op
// for backward compatibility.
export function subtractGaps(
  segments: Segment[],
  coverage: CoverageSpan[],
  _windowStart: number,
  _now: number,
): Segment[] {
  if (!coverage || coverage.length === 0) return segments
  const spans = [...coverage].sort((a, b) => a.started_at - b.started_at)
  const out: Segment[] = []
  for (const seg of segments) {
    for (const span of spans) {
      const start = Math.max(seg.start, span.started_at)
      const end = Math.min(seg.end, span.effective_end)
      if (end > start) out.push({ ...seg, start, end })
    }
  }
  return out
}

function windowLabel(minutes: number): string {
  if (minutes < 60) return `Last ${minutes}m`
  return `Last ${minutes / 60}h`
}

function getTicks(
  windowMinutes: number,
  windowStart: number,
  hour12: boolean,
): { pct: number; label: string }[] {
  let intervalMins: number
  if (windowMinutes <= 30) intervalMins = 5
  else if (windowMinutes <= 120) intervalMins = 30
  else if (windowMinutes <= 360) intervalMins = 60
  else intervalMins = 360

  const count = windowMinutes / intervalMins
  return Array.from({ length: count + 1 }, (_, i) => ({
    pct: (i / count) * 100,
    label: fmtTimestamp(windowStart + (i / count) * windowMinutes * 60, hour12),
  }))
}

type Props = {
  states: DiskState[]
  wakes?: number[] // unix timestamps of wake events to overlay as red markers
  coverage?: CoverageSpan[] // daemon sessions; uncovered intervals render as gaps
  windowMinutes?: number
}

export function StateTimeline({ states, wakes = [], coverage, windowMinutes = 1440 }: Props) {
  const { hour12 } = useTimeFormat()
  const now = Math.floor(Date.now() / 1000)
  const windowSpan = windowMinutes * 60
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

  const segments = subtractGaps(
    buildSegments(states, windowStart, now),
    coverage ?? [],
    windowStart,
    now,
  )
  const ticks = getTicks(windowMinutes, windowStart, hour12)

  const visibleWakes = wakes
    .filter((ts) => ts > windowStart && ts <= now)
    .map((ts) => ({ ts, x: ((ts - windowStart) / windowSpan) * 100 }))

  return (
    <div className="timeline">
      <div className="timeline-heading">{windowLabel(windowMinutes)}</div>
      <svg ref={svgRef} viewBox="0 0 100 20" preserveAspectRatio="none" height={20}>
        <rect x="0" y="0" width="100" height="20" fill="var(--color-timeline-bg)" />
        {segments.map((seg, i) => {
          const x = ((seg.start - windowStart) / windowSpan) * 100
          const w = ((seg.end - seg.start) / windowSpan) * 100
          return (
            <rect
              key={i}
              x={x}
              y="0"
              width={Math.max(w, minW)}
              height="20"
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
            x1={x}
            y1="0"
            x2={x}
            y2="20"
            stroke="var(--color-wake)"
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
            opacity="0.9"
            data-tooltip-id="sw-timeline-tip"
            data-tooltip-content={`Wake · ${fmtTimestamp(ts, hour12)}`}
          />
        ))}
        {/* Tick dividers — 1 CSS-px wide */}
        {ticks.slice(1, -1).map((t) => (
          <line
            key={t.pct}
            x1={t.pct}
            y1="0"
            x2={t.pct}
            y2="20"
            stroke="var(--color-bg)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            opacity="0.7"
          />
        ))}
      </svg>
      <div className="timeline-axis">
        {ticks.map((t) => (
          <span key={t.pct} style={{ left: `${t.pct}%` }}>
            {t.label}
          </span>
        ))}
      </div>
    </div>
  )
}

// ── Pool-level timeline ───────────────────────────────────────────────────────

export type PoolSegment = { start: number; end: number; poolTier: Tier | 'mixed' }

export function getTierAt(sorted: DiskState[], ts: number): Tier | null {
  let lo = 0,
    hi = sorted.length - 1,
    idx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid].recorded_at <= ts) {
      idx = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return idx === -1 ? null : sorted[idx].tier
}

export function buildPoolSegments(
  diskStates: DiskState[][],
  windowStart: number,
  now: number,
): PoolSegment[] {
  if (diskStates.length === 0) return []
  const sorted = diskStates.map((s) => [...s].sort((a, b) => a.recorded_at - b.recorded_at))

  const points = new Set<number>([windowStart, now])
  for (const states of sorted) {
    for (const s of states) {
      if (s.recorded_at > windowStart && s.recorded_at < now) points.add(s.recorded_at)
    }
  }

  const ts = [...points].sort((a, b) => a - b)
  const segs: PoolSegment[] = []
  for (let i = 0; i < ts.length - 1; i++) {
    const tiers = sorted.map((s) => getTierAt(s, ts[i])).filter((t): t is Tier => t !== null)
    if (tiers.length < sorted.length) continue
    const allSame = tiers.every((t) => t === tiers[0])
    segs.push({ start: ts[i], end: ts[i + 1], poolTier: allSame ? tiers[0] : 'mixed' })
  }
  return segs
}

// Pool-level analogue of subtractGaps — same coverage clipping, PoolSegment shape.
export function subtractPoolGaps(segments: PoolSegment[], coverage: CoverageSpan[]): PoolSegment[] {
  if (!coverage || coverage.length === 0) return segments
  const spans = [...coverage].sort((a, b) => a.started_at - b.started_at)
  const out: PoolSegment[] = []
  for (const seg of segments) {
    for (const span of spans) {
      const start = Math.max(seg.start, span.started_at)
      const end = Math.min(seg.end, span.effective_end)
      if (end > start) out.push({ ...seg, start, end })
    }
  }
  return out
}

export function PoolTimeline({
  diskIds,
  coverage,
  windowMinutes = 1440,
}: {
  diskIds: number[]
  coverage?: CoverageSpan[]
  windowMinutes?: number
}) {
  const { hour12 } = useTimeFormat()
  const [diskStates, setDiskStates] = useState<DiskState[][]>([])
  const svgRef = useRef<SVGSVGElement>(null)
  const [minW, setMinW] = useState(0.5)

  useEffect(() => {
    if (diskIds.length === 0) return
    const from = Math.floor(Date.now() / 1000) - windowMinutes * 60 - 3600
    Promise.all(diskIds.map((id) => api.getDiskStates(id, { from, limit: 2000 }))).then(
      setDiskStates,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diskIds.join(','), windowMinutes])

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

  const now = Math.floor(Date.now() / 1000)
  const windowSpan = windowMinutes * 60
  const windowStart = now - windowSpan
  const segments = subtractPoolGaps(buildPoolSegments(diskStates, windowStart, now), coverage ?? [])
  const ticks = getTicks(windowMinutes, windowStart, hour12)

  return (
    <div className="timeline pool-timeline">
      <svg ref={svgRef} viewBox="0 0 100 10" preserveAspectRatio="none" height={10}>
        <rect x="0" y="0" width="100" height="10" fill="var(--color-timeline-bg)" />
        {segments.map((seg, i) => {
          const x = ((seg.start - windowStart) / windowSpan) * 100
          const w = ((seg.end - seg.start) / windowSpan) * 100
          return (
            <rect
              key={i}
              x={x}
              y="0"
              width={Math.max(w, minW)}
              height="10"
              fill={TIER_COLOR[seg.poolTier]}
              data-tooltip-id="sw-timeline-tip"
              data-tooltip-content={`${seg.poolTier} · ${fmtTimestamp(seg.start, hour12)} – ${fmtTimestamp(seg.end, hour12)}`}
            />
          )
        })}
        {ticks.slice(1, -1).map((t) => (
          <line
            key={t.pct}
            x1={t.pct}
            y1="0"
            x2={t.pct}
            y2="10"
            stroke="var(--color-bg)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
            opacity="0.7"
          />
        ))}
      </svg>
      <div className="timeline-axis">
        {ticks.map((t) => (
          <span key={t.pct} style={{ left: `${t.pct}%` }}>
            {t.label}
          </span>
        ))}
      </div>
    </div>
  )
}
