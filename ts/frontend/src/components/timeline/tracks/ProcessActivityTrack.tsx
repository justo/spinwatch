import { useMemo, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import type { TimelineProcessEvent } from '@spinwatch/shared'
import { packLanes } from '../lib/lanes'
import { fmtDur } from '../lib/format'
import { useTimelineInteractions } from '../hooks/useTimelineInteractions'
import { useProcessHover } from '../ProcessHoverContext'
import type { TrackRenderProps } from './TrackDefinition'

export const PROCESS_LANE_H = 13
export const PROCESS_LANE_GAP = 2

// Height grows with lane count so overlapping sessions never collide. The registry
// calls this without `now`, so open sessions are measured to wall-clock now — lane
// count is stable enough between this and the render's `now` that the difference is
// invisible (and overflow is clipped either way).
export function processTrackHeight(data: TimelineProcessEvent[]): number {
  const { laneCount } = packLanes(data, Date.now())
  return laneCount * PROCESS_LANE_H + (laneCount - 1) * PROCESS_LANE_GAP
}

interface Tip { ev: TimelineProcessEvent; left: number; top: number }

// Windowed process-activity track: lane-packed IO sessions as bars. Each bar owns
// its hover (a bar-anchored tooltip + publishes to the panel's process-hover channel
// so the power track can spotlight it) and click (→ app-level emit). Panel gestures
// live on the container, so a press on empty track space still pans (design §2.3).
// The tooltip is portalled to <body> so the track row's pan-clip can't eat it.
export function ProcessActivityTrack({ data, scale, now, panelId, trackId }: TrackRenderProps<TimelineProcessEvent[]>) {
  const { placed } = useMemo(() => packLanes(data, now), [data, now])
  const { emit } = useTimelineInteractions()
  const { setHovered } = useProcessHover()
  const [tip, setTip] = useState<Tip | null>(null)

  const onEnter = (ev: TimelineProcessEvent) => (e: MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    setHovered(ev)
    setTip({ ev, left: r.left, top: r.bottom + 4 })
  }
  const onLeave = () => { setHovered(null); setTip(null) }

  return (
    <div style={{ position: 'relative', width: scale.width, height: '100%' }}>
      {placed.map(({ item, lane }) => {
        const x = scale.xOf(item.startedAt)
        const end = item.endedAt ?? now
        const w = Math.max(2, scale.xOf(end) - x)
        return (
          <div
            key={item.id}
            data-testid="process-bar"
            data-process={item.process}
            onMouseEnter={onEnter(item)}
            onMouseLeave={onLeave}
            onClick={() => emit({ trackId, panelId, datum: item, kind: 'click' })}
            style={{
              position: 'absolute',
              left: x,
              width: w,
              top: lane * (PROCESS_LANE_H + PROCESS_LANE_GAP),
              height: PROCESS_LANE_H,
              background: item.open ? 'var(--accent)' : 'var(--accent-dim)',
              borderRadius: 2,
              cursor: 'pointer',
            }}
          />
        )
      })}

      {tip && createPortal(
        <div
          data-testid="process-tooltip"
          role="tooltip"
          style={{
            position: 'fixed',
            left: tip.left,
            top: tip.top,
            zIndex: 50,
            maxWidth: 240,
            pointerEvents: 'none',
            background: 'var(--ink-1)',
            border: 'var(--border-1)',
            borderRadius: 'var(--r-sm, 3px)',
            padding: '4px 6px',
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            color: 'var(--fg-1)',
            whiteSpace: 'nowrap',
          }}
        >
          <div>{tip.ev.containerName ? `${tip.ev.containerName} · ` : ''}{tip.ev.process}</div>
          <div style={{ color: 'var(--fg-3)' }}>
            {fmtDur((tip.ev.endedAt ?? now) - tip.ev.startedAt)} · r{tip.ev.readCount} w{tip.ev.writeCount}
            {tip.ev.open ? ' · live' : ''}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
