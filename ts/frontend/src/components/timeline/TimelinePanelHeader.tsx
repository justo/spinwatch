import { POWER_STATE_BY_KEY, UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelinePowerState } from '@spinwatch/shared'
import { paletteFor, isAwake, isAsleep } from './tracks/powerStatePalette'

// Muted "status <value>" stat mirroring the app's pool inline-stat: a lowercase,
// colour-coded current state with no pill chrome. Colour is registry-driven —
// asleep states read neutral, awake states warn, the no-data key dims out.
function StatePill({ state }: { state: TimelinePowerState }) {
  const def = POWER_STATE_BY_KEY[state]
  if (!def) return null
  const valColor =
    state === UNKNOWN_STATE ? 'var(--fg-3)' : isAsleep(state) ? 'var(--fg-1)' : 'var(--warn)'
  return (
    <span style={{ fontSize: 10, color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>
      status{' '}
      <b style={{ color: valColor, fontWeight: 600, textTransform: 'lowercase' }}>
        {def.label.toLowerCase()}
      </b>
    </span>
  )
}

export interface TimelinePanelHeaderProps {
  dev: string
  pool: string
  model: string | null
  size: string | null
  currentState: TimelinePowerState
  asleepPct: number
  wakes: number
}

// Presentational panel header: status dot, device, pool chip, model · size, and
// the asleep% / wakes / status stats. Pure props — the panel computes the stats.
export function TimelinePanelHeader({
  dev,
  pool,
  model,
  size,
  currentState,
  asleepPct,
  wakes,
}: TimelinePanelHeaderProps) {
  const awake = isAwake(currentState)
  return (
    <div
      style={{
        padding: '9px 14px 8px',
        borderBottom: '1px solid var(--ink-3)',
        background: 'var(--ink-0)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            flexShrink: 0,
            background: paletteFor(currentState).text,
            boxShadow: awake ? '0 0 6px var(--accent)' : 'none',
            animation: awake ? 'dtp-pulse 1.6s ease-in-out infinite' : 'none',
          }}
        />
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-0)' }}>{dev}</span>
        <span className="dtp-poolchip">{pool}</span>
        {(model || size) && (
          <span style={{ fontSize: 10, color: 'var(--fg-3)', letterSpacing: '0.02em' }}>
            {[model, size].filter(Boolean).join(' · ')}
          </span>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 10, color: 'var(--fg-3)' }}>
            asleep <b style={{ color: 'var(--fg-1)', fontWeight: 600 }}>{asleepPct}%</b>
          </span>
          <span style={{ fontSize: 10, color: 'var(--fg-3)' }}>
            wakes{' '}
            <b style={{ color: wakes > 10 ? 'var(--warn)' : 'var(--fg-1)', fontWeight: 600 }}>{wakes}</b>
          </span>
          <StatePill state={currentState} />
        </div>
      </div>
    </div>
  )
}
