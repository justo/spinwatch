import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Disk, Tier } from '../api'

const TIER_LABEL: Record<Tier, string> = {
  spinning:  'Spinning',
  low_power: 'Low Power',
  sleep:     'Asleep',
}

function sinceLabel(ts: number | null) {
  if (!ts) return '—'
  const s = Math.floor(Date.now() / 1000) - ts
  if (s < 60)   return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

export default function Drives() {
  const [disks, setDisks] = useState<Disk[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    api.getDisks().then(d => { setDisks(d); setLoading(false) })
  }, [])

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Drives</span>
        <span className="header-meta">{disks.length} drives</span>
      </div>

      <div className="page-content">
        {loading ? (
          <div className="loading">Loading…</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Drive</th>
                <th>Pool</th>
                <th>Model</th>
                <th>Serial</th>
                <th>Spec</th>
                <th>State</th>
                <th>In State</th>
                <th>Wakes Today</th>
              </tr>
            </thead>
            <tbody>
              {disks.map(disk => {
                const tier = disk.current_tier ?? 'sleep'
                return (
                  <tr key={disk.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{disk.label ?? disk.device}</div>
                      {disk.label && <div style={{ fontSize: 11, color: 'var(--color-muted)' }}>{disk.device}</div>}
                    </td>
                    <td><span className="pool-tag">{disk.pool ?? '—'}</span></td>
                    <td style={{ color: 'var(--color-muted)', fontSize: 12 }}>{disk.model ?? '—'}</td>
                    <td className="table-mono" style={{ fontSize: 12 }}>{disk.serial ?? '—'}</td>
                    <td style={{ color: 'var(--color-muted)', fontSize: 12 }}>{disk.spec_id ?? '—'}</td>
                    <td>
                      <span className={`tier-badge ${tier}`} style={{ fontSize: 11 }}>
                        {TIER_LABEL[tier]}
                      </span>
                    </td>
                    <td className="table-mono">{sinceLabel(disk.last_state_change)}</td>
                    <td style={{ textAlign: 'right' }}>{disk.wake_count_today}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
