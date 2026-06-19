import { memo, useMemo } from 'react'
import { UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelineSegment, TimelineWakeEvent } from '@spinwatch/shared'
import { quantizeBands } from '../lib/bands'
import { paletteFor, NODATA_HATCH } from './powerStatePalette'
import type { TrackRenderProps } from './TrackDefinition'

export interface PowerTrackData {
  segments: TimelineSegment[]
  wakeEvents: TimelineWakeEvent[]
}

export const POWER_TRACK_HEIGHT = 26

// Base geometry layer: pixel-quantized power bands. Memoized on [data, window,
// width] so it never re-renders on hover (design §1.1). The band count is bounded
// by paint width, not data density. `unknown` is the only state painted specially
// — as the no-data hatch — every other key resolves through the palette registry.
function PowerStateTrackImpl({ data, scale, window, now }: TrackRenderProps<PowerTrackData>) {
  const bands = useMemo(
    () => quantizeBands(data.segments, window, scale.width, now),
    [data.segments, window, scale.width, now],
  )
  const liveEdge = now >= window.end - 1000

  return (
    <div
      style={{
        position: 'relative',
        width: scale.width,
        height: '100%',
        background: 'var(--ink-0)',
        border: '1px solid var(--ink-3)',
        borderRadius: 2,
        overflow: 'hidden',
      }}
    >
      {bands.map((b, i) => (
        <div
          key={i}
          data-testid="power-band"
          data-state={b.state}
          style={{
            position: 'absolute',
            left: b.x,
            width: Math.max(0.6, b.w),
            top: 0,
            bottom: 0,
            background: b.state === UNKNOWN_STATE ? NODATA_HATCH : paletteFor(b.state).fill,
          }}
        />
      ))}
      {liveEdge && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            top: 0,
            bottom: 0,
            width: 2,
            background: 'var(--accent)',
            boxShadow: '0 0 6px var(--accent)',
            animation: 'dtp-pulse 1.8s ease-in-out infinite',
          }}
        />
      )}
    </div>
  )
}

export const PowerStateTrack = memo(PowerStateTrackImpl)
