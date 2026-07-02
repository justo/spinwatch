import { useEffect, useState } from 'react'
import { api } from '../api'
import type { WakeCause, AttributionSource } from '../api'

// Tooltip text for the badge shown beside non-file wake causes.
const SOURCE_TITLE: Record<AttributionSource, string> = {
  file: 'Userspace file access',
  zfs: 'Detected from ZFS pool maintenance (scrub/resilver/trim)',
  txg: 'Detected from a ZFS transaction-group flush of pending writes',
  journal: 'Detected from host-daemon activity in the system journal',
}

type RangeKey = '24h' | '1w' | '1mo' | '3mo'

const RANGE_LABELS: Record<RangeKey, string> = {
  '24h': 'Past 24 h',
  '1w': 'Past week',
  '1mo': 'Past month',
  '3mo': 'Past 3 mo',
}

export function WakeCausesCard() {
  const [range, setRange] = useState<RangeKey>('24h')
  const [data, setData] = useState<WakeCause[] | null>(null)

  useEffect(() => {
    let live = true
    setData(null)
    api
      .getWakeCauses(range)
      .then((rows) => {
        if (live) setData(rows)
      })
      .catch(() => {
        if (live) setData([])
      })
    return () => {
      live = false
    }
  }, [range])

  const total = (data ?? []).reduce((s, r) => s + r.wakes, 0)
  const maxWakes = data && data.length > 0 ? data[0].wakes : 0

  return (
    <section className="sw-card">
      <header className="sw-card-head">
        <span className="eyebrow">WAKE CAUSES</span>
        <select
          className="sw-card-select"
          value={range}
          onChange={(e) => setRange(e.target.value as RangeKey)}
        >
          {(Object.keys(RANGE_LABELS) as RangeKey[]).map((k) => (
            <option key={k} value={k}>
              {RANGE_LABELS[k]}
            </option>
          ))}
        </select>
      </header>

      {data === null ? (
        <div className="loading" style={{ padding: 24 }}>
          Loading…
        </div>
      ) : data.length === 0 ? (
        <div className="loading" style={{ padding: 24, color: 'var(--color-muted)' }}>
          No attributed wakes in this period.
        </div>
      ) : (
        <table className="sw-table sw-wake-table">
          <thead>
            <tr>
              <th style={{ width: '40%', paddingLeft: 14 }}>CAUSE</th>
              <th style={{ width: '16%', textAlign: 'right' }}>WAKES</th>
              <th style={{ width: '30%' }}>SHARE</th>
              <th style={{ width: '14%', textAlign: 'right', paddingRight: 14 }}>PEAK</th>
            </tr>
          </thead>
          <tbody>
            {data.map((row) => {
              const pct = total > 0 ? Math.round((row.wakes / total) * 100) : 0
              const barW = maxWakes > 0 ? Math.round((row.wakes / maxWakes) * 100) : 0
              const hiWake = row.wakes > 200
              return (
                <tr key={`${row.process}${row.source}`}>
                  <td style={{ paddingLeft: 14 }}>
                    <span className="sw-mono" style={{ fontSize: 11, color: 'var(--fg-1)' }}>
                      {row.process}
                    </span>
                    {row.source !== 'file' && (
                      <span
                        title={SOURCE_TITLE[row.source]}
                        style={{
                          marginLeft: 6,
                          padding: '0 5px',
                          borderRadius: 4,
                          fontSize: 9,
                          background: 'var(--color-low-power, #b98)',
                          color: '#000',
                        }}
                      >
                        {row.source.toUpperCase()}
                      </span>
                    )}
                  </td>
                  <td
                    className={'sw-tnum' + (hiWake ? ' sw-num--warn' : '')}
                    style={{ textAlign: 'right', fontSize: 12 }}
                  >
                    {row.wakes.toLocaleString()}
                  </td>
                  <td>
                    <div className="sw-wake-share">
                      <div className="sw-wake-bar-track">
                        <div
                          className="sw-wake-bar-fill"
                          style={{
                            width: barW + '%',
                            background: hiWake ? 'var(--warn)' : 'var(--accent-dim)',
                          }}
                        />
                      </div>
                      <span className="sw-wake-pct">{pct}%</span>
                    </div>
                  </td>
                  <td className="sw-wake-peak" style={{ textAlign: 'right', paddingRight: 14 }}>
                    {row.peak}/hr
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      <div className="sw-wake-foot">
        <span>{data?.length ?? 0} causes</span>
        <span>{total.toLocaleString()} total wakes</span>
      </div>
    </section>
  )
}
