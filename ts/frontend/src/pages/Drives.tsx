import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Disk, Tier } from '../api'
import { Card } from '../components/ui/Card'
import { PALETTES, DEFAULT_PALETTE_KEY, tierToPowerState } from '../lib/powerStates'

const TIER_LABEL: Record<Tier, string> = {
  spinning: 'Spinning',
  low_power: 'Low Power',
  sleep: 'Asleep',
}

const palette = PALETTES[DEFAULT_PALETTE_KEY]

function stateColor(tier: Tier): string {
  return palette[tierToPowerState(tier)].color
}

export default function Drives() {
  const [disks, setDisks] = useState<Disk[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    api.getDisks().then((d) => {
      setDisks(d)
      setLoading(false)
    })
  }, [])

  if (loading) return <div className="loading">Loading…</div>

  return (
    <Card title="Drives" meta={`${disks.length} drives`}>
      <div className="sw-table-wrap">
        <table className="sw-table">
          <thead>
            <tr>
              <th>State</th>
              <th>Dev</th>
              <th>Pool</th>
              <th>Model</th>
              <th style={{ textAlign: 'right' }}>Wakes / 24h</th>
            </tr>
          </thead>
          <tbody>
            {disks.map((disk) => {
              const tier = disk.current_tier ?? 'sleep'
              return (
                <tr key={disk.id}>
                  <td>
                    <span className="sw-dot" style={{ background: stateColor(tier) }} />
                    {TIER_LABEL[tier]}
                  </td>
                  <td className="sw-mono">{disk.label ?? disk.device}</td>
                  <td className="sw-fg-3">{disk.pool ?? '—'}</td>
                  <td className="sw-fg-3">{disk.model ?? '—'}</td>
                  <td
                    className="sw-tnum"
                    style={{
                      textAlign: 'right',
                      color: disk.wake_count_today > 100 ? 'var(--warn)' : undefined,
                    }}
                  >
                    {disk.wake_count_today}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
