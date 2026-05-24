import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Stats } from '../api'
import { StatPill } from '../components/ui/StatPill'
import { useStore, selectDrives } from '../store'
import { useShallow } from 'zustand/shallow'
import { useDriveSeries } from '../hooks/useDriveSeries'
import { DriveStatePanel } from '../components/drivestate/DriveStatePanel'

export default function Dashboard() {
  const drives = useStore(useShallow(selectDrives))
  const { pools, loading } = useDriveSeries()
  const [stats, setStats] = useState<Stats | null>(null)

  useEffect(() => {
    api.getStats().then(setStats).catch(() => {})
  }, [])

  const sleeping = drives.filter(d => d.current_tier === 'sleep').length
  const total = drives.length
  const wakes = stats?.wakes_today ?? 0

  return (
    <div>
      <div className="sw-stat-row">
        <StatPill label="ASLEEP NOW" value={`${sleeping} / ${total}`} unit="drives" />
        <StatPill label="ASLEEP · 24H" value="?" />
        <StatPill label="ASLEEP · ALL TIME" value="?" />
        <StatPill label="WAKE EVENTS · 24H" value={String(wakes)} tone={wakes > 100 ? 'warn' : undefined} />
      </div>

      {loading && pools.length === 0
        ? <div className="loading">Loading drive history…</div>
        : pools.length === 0
          ? <div className="loading">Waiting for drives…</div>
          : <DriveStatePanel pools={pools} showAttrib />}
    </div>
  )
}
