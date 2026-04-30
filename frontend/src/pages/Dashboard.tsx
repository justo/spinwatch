import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Disk, Tier } from '../api'
import { DriveCard } from '../components/DriveCard'
import type { PendingState } from '../components/DriveCard'
import { DebugPanel } from '../components/DebugPanel'
import { useEventStream } from '../hooks/useEventStream'

export default function Dashboard() {
  const [disks, setDisks]               = useState<Disk[]>([])
  const [pendingStates, setPendingStates] = useState<Record<number, PendingState>>({})
  const [lastUpdated, setLastUpdated]   = useState<Date | null>(null)

  useEffect(() => {
    api.getDisks().then(d => { setDisks(d); setLastUpdated(new Date()) })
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

      <DebugPanel />
    </div>
  )
}
