import { useStore, selectView } from '../../store'
import { makeScale, type TimeWindow } from './lib/timeWindow'
import { fmtClock, fmtDay } from './lib/format'
import { useTimeFormat } from '../../hooks/useTimeFormat'

export interface CrosshairOverlayProps {
  group: string
  window: TimeWindow
  width: number
  /** Reference "today" — the hover label appends a date when it lands on a
   *  different calendar day. Defaults to the real now. */
  now?: number
}

// A 1px vertical line + time label at the group's shared hover position. It
// subscribes to `hoverTime` ALONE so mouse movement re-renders only this overlay,
// never the track stack. Hidden when there is no hover or it falls off-window. The
// time label sits at the bottom, over the x-axis tick marks.
export function CrosshairOverlay({ group, window, width, now = Date.now() }: CrosshairOverlayProps) {
  const hoverTime = useStore((s) => selectView(group)(s)?.hoverTime ?? null)
  const { hour12 } = useTimeFormat()
  if (hoverTime === null || hoverTime < window.start || hoverTime > window.end) return null
  const x = makeScale(window, width).xOf(hoverTime)

  // Append the date only when the hovered instant is on a different day than now.
  const sameDay = new Date(hoverTime).toDateString() === new Date(now).toDateString()
  const label = sameDay ? fmtClock(hoverTime, hour12) : `${fmtClock(hoverTime, hour12)}, ${fmtDay(hoverTime)}`
  // Near the right edge, anchor the label to the left of the line so it can't clip.
  const flip = x > width - 96

  return (
    <div
      data-testid="crosshair"
      style={{
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: x,
        width: 1,
        background: 'var(--accent-dim)',
        pointerEvents: 'none',
        zIndex: 4,
      }}
    >
      <span
        style={{
          position: 'absolute',
          bottom: 2,
          left: flip ? undefined : 4,
          right: flip ? 4 : undefined,
          fontSize: 9,
          fontWeight: 600,
          color: 'var(--fg-0)',
          background: 'var(--ink-1)',
          padding: '1px 4px',
          borderRadius: 2,
          boxShadow: '0 0 0 1px var(--ink-3)',
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    </div>
  )
}
