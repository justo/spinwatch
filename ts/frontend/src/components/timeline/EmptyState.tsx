import { makeScale, type TimeWindow } from './lib/timeWindow'
import { NODATA_HATCH } from './tracks/powerStatePalette'
import { POWER_TRACK_HEIGHT } from './tracks/PowerStateTrack'
import { TimeAxisTrack } from './tracks/TimeAxisTrack'
import { Labeled, LABEL_W } from './Labeled'

export interface EmptyStateProps {
  window: TimeWindow
  width: number
  now: number // epoch ms
  message?: string
}

// Treatment A: a hatched NO-DATA power band with a centred caption, over a real
// time axis — so a drive with no history still reads as a timeline at the chosen
// window rather than a blank card.
export function EmptyState({ window, width, now, message = 'no history yet' }: EmptyStateProps) {
  const scale = makeScale(window, width)
  return (
    <div>
      <Labeled label="POWER">
        <div
          style={{
            position: 'relative',
            width,
            height: POWER_TRACK_HEIGHT,
            background: NODATA_HATCH,
            border: '1px solid var(--ink-3)',
            borderRadius: 2,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <span
            style={{
              fontSize: 9.5,
              letterSpacing: '0.12em',
              textTransform: 'uppercase',
              color: 'var(--fg-3)',
              background: 'var(--ink-0)',
              padding: '1px 8px',
              borderRadius: 2,
            }}
          >
            {message}
          </span>
        </div>
      </Labeled>
      <div style={{ paddingLeft: LABEL_W, marginTop: 6 }}>
        <TimeAxisTrack data={null} scale={scale} window={window} now={now} panelId="" trackId="axis" />
      </div>
    </div>
  )
}
