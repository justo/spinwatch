import { useState } from 'react'
import { PALETTES, DEFAULT_PALETTE_KEY, POWER_STATE_KEYS } from '../../lib/powerStates'
import { calcStats } from '../../lib/bucketize'
import { PaletteContext, HoverContext } from './context'
import { TimelineBar } from './TimelineBar'
import { TimeAxis } from './TimeAxis'
import { StateBadge } from './StateBadge'
import { WakeDots } from './WakeDots'
import { SourcePills } from './SourcePills'
import type { PoolGroup } from './types'
import { api } from '../../api'

const NODATA_HATCH = [
  'repeating-linear-gradient(45deg, rgba(42,58,96,0.55) 0, rgba(42,58,96,0.55) 1px, transparent 1px, transparent 3px)',
  '#0C1426',
].join(', ')

function Legend() {
  return (
    <div className="ds-legend">
      {POWER_STATE_KEYS.map((key) => (
        <div key={key} className="ds-legend-item">
          <span
            className="ds-legend-swatch"
            style={{
              background:
                key === 'nodata' ? NODATA_HATCH : PALETTES[DEFAULT_PALETTE_KEY][key].color,
            }}
          />
          <span>{PALETTES[DEFAULT_PALETTE_KEY][key].label}</span>
        </div>
      ))}
    </div>
  )
}

function Caret({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      className="ds-caret"
      style={{ transform: open ? 'rotate(90deg)' : 'none' }}
    >
      <path
        d="M4 2.5L8 6L4 9.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SleepButton({ diskIds }: { diskIds: number[] }) {
  const [cooldown, setCooldown] = useState(false)
  const [failed, setFailed] = useState(false)
  const [hovered, setHovered] = useState(false)

  async function handleClick(e: React.MouseEvent) {
    e.stopPropagation()
    if (cooldown) return
    setCooldown(true)
    setFailed(false)
    try {
      await Promise.all(diskIds.map((id) => api.sleepDrive(id)))
    } catch {
      setFailed(true)
    }
    setTimeout(() => {
      setCooldown(false)
      setFailed(false)
    }, 3000)
  }

  const label = diskIds.length > 1 ? 'Sleep Pool' : 'Sleep Disk'

  return (
    <div style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        onClick={handleClick}
        disabled={cooldown}
        aria-label={label}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        style={{
          width: 22,
          height: 22,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: hovered ? 'var(--ink-3)' : 'var(--ink-2)',
          border: '1px solid ' + (hovered ? 'var(--ink-4)' : 'var(--ink-3)'),
          borderRadius: 'var(--r-sm)',
          color: failed ? 'var(--alert)' : hovered ? 'var(--fg-1)' : 'var(--fg-2)',
          cursor: cooldown ? 'default' : 'pointer',
          opacity: cooldown ? 0.45 : 1,
          padding: 0,
          flexShrink: 0,
          transition: 'background 80ms, color 80ms, border-color 80ms',
        }}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 7v4" />
          <path d="M7.998 9.003a5 5 0 1 0 8-.005" />
        </svg>
      </button>
      {hovered && (
        <div
          role="tooltip"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            right: 0,
            background: 'var(--ink-3)',
            border: '1px solid var(--ink-4)',
            borderRadius: 'var(--r-sm)',
            padding: '3px 7px',
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            color: 'var(--fg-1)',
            letterSpacing: '0.04em',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            boxShadow: '0 2px 6px rgba(0,0,0,0.35)',
            zIndex: 5,
          }}
        >
          {label}
        </div>
      )}
    </div>
  )
}

function PoolSection({ pool, showAttrib }: { pool: PoolGroup; showAttrib: boolean }) {
  const [open, setOpen] = useState(false)
  const stats = calcStats(pool.aggSeries)
  const poolState = pool.aggSeries[pool.aggSeries.length - 1] ?? 'nodata'

  return (
    <div className="ds-pool">
      <div className="ds-pool-head" onClick={() => setOpen((o) => !o)}>
        <div className="ds-pool-title-row">
          <Caret open={open} />
          <span className="ds-pool-name">{pool.name}</span>
          <div className="ds-pool-meta">
            <span className="ds-pool-type">
              {pool.drives.length} disk{pool.drives.length !== 1 ? 's' : ''}
            </span>
            <div className="ds-pool-stats">
              <span>
                asleep <span className="ds-pool-stat-val">{stats.asleepPct}%</span>
              </span>
              <span>
                wakes{' '}
                <span
                  className="ds-pool-stat-val"
                  style={stats.wakes > 10 ? { color: 'var(--warn)' } : undefined}
                >
                  {stats.wakes}
                </span>
              </span>
            </div>
            <StateBadge state={poolState} />
            <SleepButton diskIds={pool.drives.map((d) => d.id)} />
          </div>
        </div>
        <div className="ds-pool-bars">
          {showAttrib && <WakeDots dots={pool.wakeDots} />}
          {showAttrib && <SourcePills dots={pool.wakeDots} />}
          <TimelineBar series={pool.aggSeries} height={21} />
        </div>
      </div>

      {open && (
        <div className="ds-pool-drives">
          {pool.drives.map((d, i) => (
            <div key={d.id}>
              {i > 0 && <div className="ds-drive-divider" />}
              <div className="ds-drive-row">
                <div className="ds-drive-info-row">
                  <span className="ds-drive-dev">{d.label ?? d.device}</span>
                  {d.model && <span className="ds-drive-model">{d.model}</span>}
                  <div className="ds-drive-actions">
                    <StateBadge state={d.current} />
                    <SleepButton diskIds={[d.id]} />
                  </div>
                </div>
                <TimelineBar series={d.series} height={14} />
              </div>
            </div>
          ))}
          <TimeAxis />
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

export function DriveStatePanel({
  pools,
  showAttrib = true,
  paletteKey = DEFAULT_PALETTE_KEY,
}: DriveStatePanelProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const palette = PALETTES[paletteKey] ?? PALETTES[DEFAULT_PALETTE_KEY]

  return (
    <HoverContext.Provider value={{ hoverIdx, setHoverIdx }}>
      <PaletteContext.Provider value={palette}>
        <div className="ds-panel">
          <Legend />
          {pools.map((p) => (
            <PoolSection key={p.name} pool={p} showAttrib={showAttrib} />
          ))}
        </div>
      </PaletteContext.Provider>
    </HoverContext.Provider>
  )
}
