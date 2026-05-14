import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { Disk, DiskState } from '../api'
import { StateTimeline } from '../components/StateTimeline'

type DiskWithStates = { disk: Disk; states: DiskState[] }

export default function Timeline() {
  const [rows, setRows]     = useState<DiskWithStates[]>([])
  const [loading, setLoading] = useState(true)
  const fetchedRef = useRef(false)

  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true

    api.getDisks().then(async disks => {
      const from = Math.floor(Date.now() / 1000) - 25 * 3600
      const all = await Promise.all(
        disks.map(disk =>
          api.getDiskStates(disk.id, { from, limit: 2000 })
             .then(states => ({ disk, states }))
        )
      )
      setRows(all)
      setLoading(false)
    })
  }, [])

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Timeline</span>
        <span className="header-meta">24h view · all drives</span>
      </div>

      <div className="page-content">
        {loading ? (
          <div className="loading">Loading…</div>
        ) : (
          <div className="timeline-grid">
            {rows.map(({ disk, states }) => (
              <div key={disk.id} className="timeline-row">
                <div className="timeline-row-label">
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{disk.label ?? disk.device}</div>
                  <div style={{ fontSize: 11, color: 'var(--color-muted)' }}>{disk.pool ?? '—'}</div>
                </div>
                <div className="timeline-row-chart">
                  <StateTimeline states={states} windowMinutes={1440} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
