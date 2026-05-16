import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Disk, Tier, DaemonStatus } from '../api'
import { DriveCard } from '../components/DriveCard'
import { PoolTimeline } from '../components/StateTimeline'
import type { PendingState } from '../components/DriveCard'
import { useEventStream } from '../hooks/useEventStream'

function poolMounted(pool: string, status: DaemonStatus | null): boolean | null {
  // null  → unknown (poll loop hasn't reported fatrace status yet)
  // false → pool not visible to the probe container
  // true  → pool is accessible and fatrace can watch it
  if (!status || status.fatrace_paths === undefined) return null
  if (status.fatrace_paths === null) return null  // fatrace disabled — no alert, different issue
  return status.fatrace_paths.some(p => p.split('/').includes(pool))
}

function PoolAlert({ pool }: { pool: string }) {
  return (
    <div style={{
      display: 'flex',
      alignItems: 'flex-start',
      gap: '0.5rem',
      margin: '0 0 0.75rem',
      padding: '0.5rem 0.65rem',
      borderRadius: 5,
      background: 'rgba(251,191,36,0.08)',
      border: '1px solid rgba(251,191,36,0.25)',
      fontSize: 12,
      lineHeight: 1.4,
      color: 'rgb(251,191,36)',
    }}>
      <span style={{ fontSize: 14, flexShrink: 0 }}>⚠</span>
      <span>
        <strong>/mnt/{pool}</strong> is not visible to the probe container.
        Wake attribution is unavailable for this pool.
        Add <code style={{ fontSize: 11 }}>- /mnt/{pool}:/mnt/{pool}:ro</code> to the probe volumes in docker-compose.yml and rebuild.
      </span>
    </div>
  )
}

export default function Dashboard() {
  const [disks, setDisks]               = useState<Disk[]>([])
  const [pendingStates, setPendingStates] = useState<Record<number, PendingState>>({})
  const [lastUpdated, setLastUpdated]   = useState<Date | null>(null)
  const [daemon, setDaemon]             = useState<DaemonStatus | null>(null)

  useEffect(() => {
    api.getDisks().then(d => { setDisks(d); setLastUpdated(new Date()) })
    api.getDaemonStatus().then(setDaemon).catch(() => {})
  }, [])

  useEventStream({
    state: (data) => {
      const d = data as { disk_id: number; raw_state: string; tier: Tier; recorded_at: number }
      setDisks(prev => prev.map(disk =>
        disk.id === d.disk_id
          ? { ...disk, current_raw_state: d.raw_state, current_tier: d.tier, last_state_change: d.recorded_at }
          : disk
      ))
      setPendingStates(prev => ({ ...prev, [d.disk_id]: d }))
      setLastUpdated(new Date())
    },
  })

  const spinning = disks.filter(d => d.current_tier === 'spinning').length
  const lowPower = disks.filter(d => d.current_tier === 'low_power').length
  const sleeping = disks.filter(d => d.current_tier === 'sleep').length

  const poolMap = new Map<string, Disk[]>()
  for (const disk of disks) {
    const pool = disk.pool ?? 'Unknown'
    if (!poolMap.has(pool)) poolMap.set(pool, [])
    poolMap.get(pool)!.push(disk)
  }
  const pools = [...poolMap.entries()]

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Dashboard</span>
        {lastUpdated && (
          <span className="header-meta">updated {lastUpdated.toLocaleTimeString()}</span>
        )}
      </div>

      <div className="stats-bar">
        <div className="stat">
          <span className="stat-dot spinning" />
          <span className="stat-value">{spinning}</span>
          <span className="stat-label">spinning</span>
        </div>
        <div className="stat">
          <span className="stat-dot low_power" />
          <span className="stat-value">{lowPower}</span>
          <span className="stat-label">low power</span>
        </div>
        <div className="stat">
          <span className="stat-dot sleep" />
          <span className="stat-value">{sleeping}</span>
          <span className="stat-label">sleeping</span>
        </div>
        <div className="stats-divider" />
        <div className="stat">
          <span className="stat-value">{disks.length}</span>
          <span className="stat-label">watched</span>
        </div>
      </div>

      {disks.length === 0 ? (
        <div className="loading">Waiting for drives…</div>
      ) : (
        <div className="pools-grid">
          {pools.map(([pool, poolDisks]) => (
            <div key={pool} className="pool-column">
              <div className="pool-heading">{pool}</div>
              <PoolTimeline diskIds={poolDisks.map(d => d.id)} />
              {poolMounted(pool, daemon) === false && <PoolAlert pool={pool} />}
              <div className="drive-list">
                {poolDisks.map(disk => (
                  <DriveCard
                    key={disk.id}
                    disk={disk}
                    pendingState={pendingStates[disk.id]}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
