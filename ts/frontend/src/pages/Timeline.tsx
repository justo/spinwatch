import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import type { Stats } from '../api'
import { useShallow } from 'zustand/shallow'
import { useStore, selectDrives, selectTracks } from '../store'
import { useDriveSeries } from '../hooks/useDriveSeries'
import { PaletteContext, HoverContext } from '../components/drivestate/context'
import { DriveTimelineCard } from '../components/drivestate/DriveTimelineCard'
import { ProcessActivityTrack } from '../components/drivestate/ProcessActivityTrack'
import { StatPill } from '../components/ui/StatPill'
import { PALETTES, DEFAULT_PALETTE_KEY } from '../lib/powerStates'
import type { PoolGroup } from '../components/drivestate/types'

// Composite key so a drive that moved between pools stays distinct per section.
const driveKey = (pool: string, id: number) => `${pool}:${id}`

// % of the last-24h drive×segment grid spent asleep (ignoring nodata gaps).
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

export default function Timeline() {
  const drives = useStore(useShallow(selectDrives))
  const showActivity = useStore((s) => selectTracks(s).showProcessEvents)
  const { pools, loading, windowStart, now } = useDriveSeries()
  const [stats, setStats] = useState<Stats | null>(null)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const palette = PALETTES[DEFAULT_PALETTE_KEY]

  useEffect(() => {
    api
      .getStats()
      .then(setStats)
      .catch(() => {})
  }, [])

  const allKeys = useMemo(
    () => pools.flatMap((p) => p.drives.map((d) => driveKey(p.name, d.id))),
    [pools],
  )
  const [openSet, setOpenSet] = useState<Set<string>>(new Set())

  // Default every drive's log to open once the data lands; re-sync if the set
  // of drives changes. (Empty user-collapsed state is fine — this only seeds it.)
  useEffect(() => {
    setOpenSet(new Set(allKeys))
  }, [allKeys.join(',')]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (key: string) =>
    setOpenSet((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })

  const allOpen = allKeys.length > 0 && openSet.size === allKeys.length
  const setAll = (open: boolean) => setOpenSet(open ? new Set(allKeys) : new Set())

  const asleep24h = asleep24hPct(pools)
  const driveCount = drives.length

  return (
    <div>
      <div className="sw-stat-row" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
        <StatPill
          label="WAKE EVENTS · 24H"
          value={String(stats?.wakes_today ?? 0)}
          tone={(stats?.wakes_today ?? 0) > 100 ? 'warn' : undefined}
        />
        <StatPill
          label="ASLEEP · 24H"
          value={asleep24h == null ? '—' : String(asleep24h)}
          unit={asleep24h == null ? undefined : '% spun down'}
        />
        <StatPill label="DRIVES MONITORED" value={String(driveCount).padStart(2, '0')} />
      </div>

      <HoverContext.Provider value={{ hoverIdx, setHoverIdx }}>
        <PaletteContext.Provider value={palette}>
          <div className="tlx-toolbar">
            <span className="eyebrow">PER-DRIVE HISTORY</span>
            <span className="tlx-toolbar-meta">
              {allKeys.length} drive{allKeys.length !== 1 ? 's' : ''} · expand for full event log
            </span>
            {allKeys.length > 0 && (
              <button className="tlx-toolbar-btn" onClick={() => setAll(!allOpen)}>
                {allOpen ? 'collapse all' : 'expand all'}
              </button>
            )}
          </div>

          {loading && pools.length === 0 ? (
            <div className="loading">Loading drive history…</div>
          ) : pools.length === 0 ? (
            <div className="loading">Waiting for drives…</div>
          ) : (
            <div className="tlx-stack">
              {pools.map((pool) => (
                <div key={pool.name} className="tlx-pool">
                  <div className="tlx-pool-label">
                    <span className="eyebrow tlx-pool-name">{pool.name}</span>
                    <span className="tlx-pool-meta">
                      {pool.drives.length} disk{pool.drives.length !== 1 ? 's' : ''}
                    </span>
                    <div className="tlx-pool-rule" />
                  </div>
                  {/* Continuous IO attribution is pool-level: one activity track
                      per pool, recording read/write activity by process across
                      the whole pool (#84). */}
                  {showActivity && pool.activity.length > 0 && (
                    <div className="tlx-pool-activity">
                      <span className="eyebrow tlx-pool-activity-label">pool activity</span>
                      <ProcessActivityTrack
                        sessions={pool.activity}
                        windowStart={windowStart}
                        now={now}
                      />
                    </div>
                  )}
                  {pool.drives.map((d) => {
                    const key = driveKey(pool.name, d.id)
                    return (
                      <DriveTimelineCard
                        key={key}
                        drive={d}
                        palette={palette}
                        windowStart={windowStart}
                        now={now}
                        open={openSet.has(key)}
                        onToggle={() => toggle(key)}
                      />
                    )
                  })}
                </div>
              ))}
            </div>
          )}
        </PaletteContext.Provider>
      </HoverContext.Provider>
    </div>
  )
}
