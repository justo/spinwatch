import { useState } from 'react'
import { PALETTES, DEFAULT_PALETTE_KEY, POWER_STATE_KEYS } from '../../lib/powerStates'
import { calcStats } from '../../lib/bucketize'
import { PaletteContext, HoverContext } from './context'
import { TimelineBar } from './TimelineBar'
import { StateBadge } from './StateBadge'
import { WakeDots } from './WakeDots'
import type { PoolGroup } from './types'

const NODATA_HATCH = [
  'repeating-linear-gradient(45deg, rgba(42,58,96,0.55) 0, rgba(42,58,96,0.55) 1px, transparent 1px, transparent 3px)',
  '#0C1426',
].join(', ')

function Legend() {
  return (
    <div className="ds-legend">
      {POWER_STATE_KEYS.map(key => (
        <div key={key} className="ds-legend-item">
          <span
            className="ds-legend-swatch"
            style={{ background: key === 'nodata' ? NODATA_HATCH : PALETTES[DEFAULT_PALETTE_KEY][key].color }}
          />
          <span>{PALETTES[DEFAULT_PALETTE_KEY][key].label}</span>
        </div>
      ))}
    </div>
  )
}

function TimeAxis({ inset = 0 }: { inset?: number }) {
  return (
    <div className="ds-axis" style={{ paddingLeft: inset }}>
      <span>−24h</span><span>−18h</span><span>−12h</span><span>−6h</span><span>NOW</span>
    </div>
  )
}

function Caret({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" className="ds-caret" style={{ transform: open ? 'rotate(90deg)' : 'none' }}>
      <path d="M4 2.5L8 6L4 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const LABEL_COL = 80

function PoolSection({ pool, showAttrib }: { pool: PoolGroup; showAttrib: boolean }) {
  const [open, setOpen] = useState(false)
  const stats = calcStats(pool.aggSeries)
  const poolState = pool.aggSeries[pool.aggSeries.length - 1] ?? 'nodata'

  return (
    <div className="ds-pool">
      <div className="ds-pool-head" onClick={() => setOpen(o => !o)}>
        <div className="ds-pool-title-row">
          <Caret open={open} />
          <span className="ds-pool-name">{pool.name}</span>
          <div className="ds-pool-meta">
            <span className="ds-pool-type">{pool.drives.length} disk{pool.drives.length !== 1 ? 's' : ''}</span>
            <div className="ds-pool-stats">
              <span>asleep <span className="ds-pool-stat-val">{stats.asleepPct}%</span></span>
              <span>wakes <span className="ds-pool-stat-val" style={stats.wakes > 10 ? { color: 'var(--warn)' } : undefined}>{stats.wakes}</span></span>
            </div>
            <StateBadge state={poolState} />
          </div>
        </div>
        <div className="ds-pool-bars">
          {showAttrib && <WakeDots dots={pool.wakeDots} />}
          <TimelineBar series={pool.aggSeries} height={21} />
        </div>
      </div>

      {open && (
        <div className="ds-pool-drives">
          {pool.drives.map(d => (
            <div key={d.id} className="ds-drive-row">
              <div className="ds-drive-label">
                <span className="ds-drive-dev">{d.label ?? d.device}</span>
                {d.model && <span className="ds-drive-model">{d.model}</span>}
              </div>
              <TimelineBar series={d.series} height={18} />
              <StateBadge state={d.current} />
            </div>
          ))}
          <TimeAxis inset={LABEL_COL + 10} />
        </div>
      )}
    </div>
  )
}

interface DriveStatePanelProps {
  pools: PoolGroup[]
  showAttrib?: boolean
  paletteKey?: string
}

export function DriveStatePanel({ pools, showAttrib = true, paletteKey = DEFAULT_PALETTE_KEY }: DriveStatePanelProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const palette = PALETTES[paletteKey] ?? PALETTES[DEFAULT_PALETTE_KEY]

  return (
    <HoverContext.Provider value={{ hoverIdx, setHoverIdx }}>
      <PaletteContext.Provider value={palette}>
        <div className="ds-panel">
          <Legend />
          {pools.map(p => <PoolSection key={p.name} pool={p} showAttrib={showAttrib} />)}
        </div>
      </PaletteContext.Provider>
    </HoverContext.Provider>
  )
}
