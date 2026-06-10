import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { Disk, DiskState, Coverage } from '../api'
import { StateTimeline } from '../components/StateTimeline'

const TIER_CSS: Record<string, string> = {
  spinning:  'var(--tier-awake)',
  low_power: 'var(--tier-low-power)',
  sleep:     'var(--tier-asleep)',
}

type DiskWithStates = { disk: Disk; states: DiskState[] }

export default function Timeline() {
  const [rows, setRows]     = useState<DiskWithStates[]>([])
  const [coverage, setCoverage] = useState<Coverage[]>([])
  const [loading, setLoading] = useState(true)
  const fetchedRef = useRef(false)

  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true

    api.getDisks().then(async disks => {
      const now  = Math.floor(Date.now() / 1000)
      const from = now - 25 * 3600
      const [all, cov] = await Promise.all([
        Promise.all(
          disks.map(disk =>
            api.getDiskStates(disk.id, { from, limit: 2000 })
               .then(states => ({ disk, states }))
          )
        ),
        api.getCoverage({ from, to: now }),
      ])
      setRows(all)
      setCoverage(cov)
      setLoading(false)
    })
  }, [])

  return (
    <div>
      <div className="page-content">
        {loading ? (
          <div className="loading">Loading…</div>
        ) : (
          <div className="tlx-stack">
            {rows.map(({ disk, states }) => (
              <div key={disk.id} className="tlx-drive">
                <div className="tlx-drive__head" style={{ cursor: 'default' }}>
                  <span
                    className={`tlx-dot${disk.current_tier === 'spinning' ? ' is-awake' : ''}`}
                    style={{ background: TIER_CSS[disk.current_tier ?? 'sleep'] ?? 'var(--tier-nodata)' }}
                  />
                  <span className="tlx-dev">{disk.label ?? disk.device}</span>
                  {disk.model && <span className="tlx-model">{disk.model}</span>}
                  {disk.pool && (
                    <div className="tlx-head-right"><span>{disk.pool}</span></div>
                  )}
                </div>
                <div className="tlx-timeline">
                  <StateTimeline states={states} coverage={coverage} windowMinutes={1440} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
