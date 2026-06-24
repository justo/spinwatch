import { makeScale, type TimeWindow } from './lib/timeWindow'

export interface NowMarkerProps {
  window: TimeWindow
  width: number
  now: number // epoch ms
}

// A vertical orange line at the current instant, spanning the whole track stack.
// Once you scroll/zoom off the live edge, "now" is no longer the right edge of the
// window — this keeps it findable. Hidden when now falls outside the window.
export function NowMarker({ window, width, now }: NowMarkerProps) {
  if (now < window.start || now > window.end) return null
  const x = makeScale(window, width).xOf(now)
  return (
    <div
      data-testid="now-marker"
      style={{
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: x,
        width: 1,
        marginLeft: -0.5,
        background: '#F2933C',
        boxShadow: '0 0 6px rgba(242, 147, 60, 0.7)',
        pointerEvents: 'none',
        zIndex: 3,
      }}
    />
  )
}
