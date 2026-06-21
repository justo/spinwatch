import { useStore, selectView } from '../../store'
import { makeScale, type TimeWindow } from './lib/timeWindow'
import { fmtClock } from './lib/format'
import { useTimeFormat } from '../../hooks/useTimeFormat'

export interface CrosshairOverlayProps {
  group: string
  window: TimeWindow
  width: number
}

// A 1px vertical line + time label at the group's shared hover position. It
// subscribes to `hoverTime` ALONE so mouse movement re-renders only this overlay,
// never the track stack. Hidden when there is no hover or it falls off-window.
export function CrosshairOverlay({ group, window, width }: CrosshairOverlayProps) {
  const hoverTime = useStore((s) => selectView(group)(s)?.hoverTime ?? null)
  const { hour12 } = useTimeFormat()
  if (hoverTime === null || hoverTime < window.start || hoverTime > window.end) return null
  const x = makeScale(window, width).xOf(hoverTime)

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
        zIndex: 5,
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: -2,
          left: 4,
          fontSize: 9,
          color: 'var(--fg-2)',
          background: 'var(--ink-1)',
          padding: '0 3px',
          whiteSpace: 'nowrap',
        }}
      >
        {fmtClock(hoverTime, hour12)}
      </span>
    </div>
  )
}
