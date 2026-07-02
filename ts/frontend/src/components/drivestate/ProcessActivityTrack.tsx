import { useMemo, useState } from 'react'
import type { ActivitySession } from '../../api'

// ProcessActivityTrack renders continuous IO attribution sessions (#84) as
// ranged bars: each bar is one identity's run of read/write activity on the
// pool, answering "who's keeping this pool busy?" — the descriptive,
// over-an-interval counterpart to the wake dots' causal instants.
//
// Attribution is pool-level (ZFS spreads IO across the vdev, so it's the pool,
// not any one drive, that activity keeps spinning), so this track is rendered
// once per pool. Overlapping identities are packed into lanes so concurrent
// talkers stay legible.

interface ProcessActivityTrackProps {
  sessions: ActivitySession[]
  windowStart: number
  now: number
  laneHeight?: number
}

export interface Placed {
  s: ActivitySession
  left: number // 0..1 of the window
  width: number // 0..1 of the window
  lane: number
}

// placeSessions clamps each session to [windowStart, now], packs overlapping
// sessions into lanes (earliest-first, first lane whose previous bar has ended),
// and returns the placed bars plus the lane count. Pure, so the packing is
// unit-tested independently of rendering.
export function placeSessions(
  sessions: ActivitySession[],
  windowStart: number,
  now: number,
): { placed: Placed[]; lanes: number } {
  const span = Math.max(1, now - windowStart)
  const ordered = [...sessions].sort((a, b) => a.started_at - b.started_at)
  const laneEnds: number[] = [] // last ended_at placed in each lane
  const placed: Placed[] = []

  for (const s of ordered) {
    const start = Math.max(s.started_at, windowStart)
    const end = Math.min(s.ended_at, now)
    if (end < start) continue
    let lane = laneEnds.findIndex((e) => e <= start)
    if (lane === -1) {
      lane = laneEnds.length
      laneEnds.push(end)
    } else laneEnds[lane] = end
    placed.push({
      s,
      left: (start - windowStart) / span,
      width: Math.max((end - start) / span, 0.004), // keep instants visible
      lane,
    })
  }
  return { placed, lanes: Math.max(1, laneEnds.length) }
}

// A stable, well-spread hue per identity so the same process keeps its colour.
function hueFor(key: string): number {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 360
  return h
}

function identityLabel(s: ActivitySession): string {
  return s.container_name || s.process_name
}

function fmtDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  return m ? `${h}h ${m}m` : `${h}h`
}

export function ProcessActivityTrack({
  sessions,
  windowStart,
  now,
  laneHeight = 9,
}: ProcessActivityTrackProps) {
  const [hover, setHover] = useState<number | null>(null)

  const { placed, lanes } = useMemo(
    () => placeSessions(sessions, windowStart, now),
    [sessions, windowStart, now],
  )

  if (placed.length === 0) return null

  return (
    <div
      className="pat"
      style={{ position: 'relative', height: lanes * (laneHeight + 1), marginTop: 3 }}
    >
      {placed.map((p, i) => {
        const hue = hueFor(`${p.s.process_name}\x1f${p.s.container_name}`)
        return (
          <div
            key={p.s.id}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover((h) => (h === i ? null : h))}
            title={identityLabel(p.s)}
            style={{
              position: 'absolute',
              left: `${p.left * 100}%`,
              width: `${p.width * 100}%`,
              top: p.lane * (laneHeight + 1),
              height: laneHeight,
              borderRadius: 2,
              background: `hsl(${hue} 60% 55% / ${p.s.open ? 0.95 : 0.7})`,
              cursor: 'default',
            }}
          />
        )
      })}
      {hover !== null && placed[hover] && (
        <div
          className="pat__tip"
          style={{
            position: 'absolute',
            left: `${Math.min(placed[hover]!.left * 100, 80)}%`,
            bottom: lanes * (laneHeight + 1) + 4,
            zIndex: 5,
          }}
        >
          <b>{identityLabel(placed[hover]!.s)}</b>
          {' · '}
          {fmtDuration(placed[hover]!.s.ended_at - placed[hover]!.s.started_at)} active
          {' · '}
          {placed[hover]!.s.read_count}r/{placed[hover]!.s.write_count}w
          {placed[hover]!.s.open ? ' · live' : ''}
        </div>
      )}
    </div>
  )
}
