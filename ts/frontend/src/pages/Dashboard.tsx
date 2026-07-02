import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Stats } from '../api'
import { StatPill } from '../components/ui/StatPill'
import { Card } from '../components/ui/Card'
import { Toggle } from '../components/ui/Toggle'
import { useStore, selectDrives } from '../store'
import { useShallow } from 'zustand/shallow'
import { useDriveSeries } from '../hooks/useDriveSeries'
import { useDaemonStatus } from '../hooks/useDaemonStatus'
import { DriveStatePanel } from '../components/drivestate/DriveStatePanel'
import { WakeCausesCard } from '../components/WakeCausesCard'
import { AlertList } from '../components/AlertList'
import { PALETTES, DEFAULT_PALETTE_KEY } from '../lib/powerStates'
import type { PoolGroup } from '../components/drivestate/types'

// Aggregate state colour + label for a pool's status chip in the hero header.
function poolChip(pool: PoolGroup): { color: string; label: string } {
  const states = pool.drives.map((d) => d.current)
  if (states.some((s) => s === 'awake')) return { color: 'var(--ok)', label: 'active' }
  if (states.some((s) => s === 'lowpower')) return { color: 'var(--warn)', label: 'idle' }
  return { color: '#2E3D5C', label: 'asleep' }
}

// % of the last-24h drive×segment grid spent asleep.
function asleep24hPct(pools: PoolGroup[]): number | null {
  let asleep = 0
  let total = 0
  for (const pool of pools) {
    for (const d of pool.drives) {
      for (const s of d.series) {
        if (s === 'nodata') continue
        total++
        if (s === 'asleep') asleep++
      }
    }
  }
  if (total === 0) return null
  return Math.round((asleep / total) * 100)
}

const GearIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="3" />
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
  </svg>
)

export default function Dashboard() {
  const drives = useStore(useShallow(selectDrives))
  const { pools, loading } = useDriveSeries()
  const daemon = useDaemonStatus()
  const [stats, setStats] = useState<Stats | null>(null)

  const [showAttrib, setShowAttrib] = useState(true)
  const [paletteKey, setPaletteKey] = useState(DEFAULT_PALETTE_KEY)
  const [configOpen, setConfigOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    api
      .getStats()
      .then(setStats)
      .catch(() => {})
  }, [])

  function pollNow() {
    setRefreshing(true)
    Promise.all([
      useStore
        .getState()
        .loadDrives()
        .catch(() => {}),
      api
        .getStats()
        .then(setStats)
        .catch(() => {}),
    ]).finally(() => setRefreshing(false))
  }

  const sleeping = drives.filter((d) => d.current_tier === 'sleep').length
  const total = drives.length
  const asleep24h = asleep24hPct(pools)
  const online = daemon?.online ?? false

  return (
    <div>
      <div className="sw-stat-row">
        <StatPill label="ASLEEP NOW" value={`${sleeping} / ${total}`} unit="drives" />
        <StatPill
          label="ASLEEP · 24H"
          value={asleep24h == null ? '—' : String(asleep24h)}
          unit={asleep24h == null ? undefined : '% spun down'}
        />
        <StatPill
          label="WAKE EVENTS · 24H"
          value={String(stats?.wakes_today ?? 0)}
          tone={(stats?.wakes_today ?? 0) > 100 ? 'warn' : undefined}
        />
        <StatPill label="WAKE EVENTS · 7D" value={String(stats?.wakes_7d ?? 0)} />
      </div>

      {/* ── Hero: Drive State Panel ── */}
      <div className="sw-hero-card">
        <header className="sw-hero-head">
          <div className="sw-hero-head-left">
            <span className="eyebrow" style={{ color: 'var(--accent)', letterSpacing: '0.12em' }}>
              DRIVE STATE
            </span>
            <span className="sw-hero-divider" />
            <div className="sw-pool-chips">
              {pools.map((pool) => {
                const chip = poolChip(pool)
                return (
                  <span key={pool.name} className="sw-pool-chip">
                    <span className="sw-pool-chip-dot" style={{ background: chip.color }} />
                    {pool.name} · {chip.label}
                  </span>
                )
              })}
            </div>
          </div>
          <div className="sw-hero-head-right">
            <span className="sw-hero-poll">
              <span
                className="sw-live-dot"
                style={online ? undefined : { background: 'var(--fg-3)', animation: 'none' }}
              />
              {online ? 'polling' : 'offline'}
            </span>
            <button className="sw-btn sw-btn--ghost" onClick={pollNow} disabled={refreshing}>
              ↻ poll now
            </button>
            <button
              className="sw-btn sw-btn--ghost sw-hero-gear"
              onClick={() => setConfigOpen((v) => !v)}
              style={configOpen ? { color: 'var(--accent)' } : undefined}
              title="Display options"
              aria-label="Display options"
            >
              <GearIcon />
            </button>
          </div>
        </header>
        <div className="sw-hero-body">
          {loading && pools.length === 0 ? (
            <div className="loading">Loading drive history…</div>
          ) : pools.length === 0 ? (
            <div className="loading">Waiting for drives…</div>
          ) : (
            <DriveStatePanel pools={pools} showAttrib={showAttrib} paletteKey={paletteKey} />
          )}
        </div>
      </div>

      {/* ── Secondary row: Wake causes + Alerts ── */}
      <div className="sw-grid-2">
        <WakeCausesCard />
        <Card title="ALERTS" meta="2 unacked · 4 total">
          <AlertList />
        </Card>
      </div>

      {/* ── Display options slide panel ── */}
      {configOpen && <div className="sw-config-overlay" onClick={() => setConfigOpen(false)} />}
      <div className={'sw-config-panel' + (configOpen ? ' is-open' : '')}>
        <div className="sw-config-head">
          <span className="eyebrow">DISPLAY OPTIONS</span>
          <button
            className="sw-btn sw-btn--ghost"
            onClick={() => setConfigOpen(false)}
            style={{ padding: '3px 7px', fontSize: 12 }}
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div className="sw-settings" style={{ padding: '8px 16px', overflowY: 'auto' }}>
          <div className="sw-set-row">
            <div>
              <div className="sw-set-label">Process attribution</div>
              <div className="sw-set-help">Process pills on wake events</div>
            </div>
            <Toggle checked={showAttrib} onChange={setShowAttrib} />
          </div>
          <div className="sw-set-row" style={{ borderBottom: 0 }}>
            <div>
              <div className="sw-set-label">Color palette</div>
              <div className="sw-set-help">Timeline state colors</div>
            </div>
            <select
              className="sw-card-select"
              value={paletteKey}
              onChange={(e) => setPaletteKey(e.target.value)}
            >
              {Object.entries(PALETTES).map(([k, p]) => (
                <option key={k} value={k}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </div>
  )
}
