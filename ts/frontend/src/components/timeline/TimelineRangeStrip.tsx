import { fmtDateTime, fmtDur } from './lib/format'
import { useTimeFormat } from '../../hooks/useTimeFormat'

export interface TimelineRangeStripProps {
  start: number
  end: number
  now: number // epoch ms
  onJumpNow?: () => void
}

// Range / history / live strip: window bounds + span on the left; on the right a
// HISTORY badge + "now ⇥" jump when the window trails the present, else a LIVE dot.
export function TimelineRangeStrip({ start, end, now, onJumpNow }: TimelineRangeStripProps) {
  const { hour12 } = useTimeFormat()
  const isHistory = end < now - 60_000
  const spanLabel = fmtDur(end - start)

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '5px 14px',
        fontSize: 9.5,
        color: 'var(--fg-3)',
        borderBottom: '1px solid var(--ink-3)',
      }}
    >
      <span style={{ letterSpacing: '0.02em' }}>
        {fmtDateTime(start, hour12)} <span style={{ color: 'var(--ink-4)' }}>→</span>{' '}
        {isHistory ? fmtDateTime(end, hour12) : 'now'}
      </span>
      <span style={{ color: 'var(--ink-4)' }}>·</span>
      <span>{spanLabel} window</span>
      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
        {isHistory ? (
          <>
            <span
              style={{
                color: 'var(--warn)',
                fontSize: 8.5,
                letterSpacing: '0.1em',
                textTransform: 'uppercase',
                border: '1px solid color-mix(in oklab, var(--warn) 35%, var(--ink-3))',
                borderRadius: 2,
                padding: '1px 6px',
              }}
            >
              history
            </span>
            <button
              type="button"
              className="dtp-chip"
              onClick={onJumpNow}
              disabled={!onJumpNow}
            >
              now ⇥
            </button>
          </>
        ) : (
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--ok)' }}>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'var(--ok)',
                animation: 'dtp-pulse 2s ease-in-out infinite',
              }}
            />{' '}
            live
          </span>
        )}
      </div>
    </div>
  )
}
