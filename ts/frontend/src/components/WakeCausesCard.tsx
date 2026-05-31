import { useState } from 'react'

interface WakeRow {
  process: string
  pid: number
  wakes: number
  peak: number
}

type RangeKey = '24h' | '1w' | '1mo' | '3mo'

// Static placeholder data — there is no wake-cause aggregation endpoint yet.
const WAKE_PROCESS_DATA: Record<RangeKey, WakeRow[]> = {
  '24h': [
    { process: 'smartd',   pid: 1234, wakes: 312, peak: 22 },
    { process: 'rsync',    pid: 2891, wakes:  47, peak:  4 },
    { process: 'nfsd',     pid: 3104, wakes:  31, peak:  3 },
    { process: 'zed',      pid: 1456, wakes:  22, peak:  2 },
    { process: 'periodic', pid: 3301, wakes:   8, peak:  1 },
    { process: 'smbd',     pid: 2744, wakes:   5, peak:  1 },
    { process: 'syslogd',  pid: 2011, wakes:   2, peak:  1 },
  ],
  '1w': [
    { process: 'smartd',   pid: 1234, wakes: 2184, peak: 22 },
    { process: 'rsync',    pid: 2891, wakes:  329, peak:  6 },
    { process: 'nfsd',     pid: 3104, wakes:  217, peak:  5 },
    { process: 'zed',      pid: 1456, wakes:  154, peak:  4 },
    { process: 'periodic', pid: 3301, wakes:   56, peak:  2 },
    { process: 'smbd',     pid: 2744, wakes:   35, peak:  2 },
    { process: 'syslogd',  pid: 2011, wakes:   14, peak:  1 },
  ],
  '1mo': [
    { process: 'smartd',   pid: 1234, wakes: 9360, peak: 22 },
    { process: 'rsync',    pid: 2891, wakes: 1410, peak:  6 },
    { process: 'nfsd',     pid: 3104, wakes:  930, peak:  8 },
    { process: 'zed',      pid: 1456, wakes:  660, peak:  4 },
    { process: 'periodic', pid: 3301, wakes:  240, peak:  3 },
    { process: 'smbd',     pid: 2744, wakes:  150, peak:  3 },
    { process: 'syslogd',  pid: 2011, wakes:   60, peak:  1 },
  ],
  '3mo': [
    { process: 'smartd',   pid: 1234, wakes: 28080, peak: 22 },
    { process: 'rsync',    pid: 2891, wakes:  4230, peak:  6 },
    { process: 'nfsd',     pid: 3104, wakes:  2790, peak:  9 },
    { process: 'zed',      pid: 1456, wakes:  1980, peak:  5 },
    { process: 'periodic', pid: 3301, wakes:   720, peak:  3 },
    { process: 'smbd',     pid: 2744, wakes:   450, peak:  3 },
    { process: 'syslogd',  pid: 2011, wakes:   180, peak:  1 },
  ],
}

const RANGE_LABELS: Record<RangeKey, string> = {
  '24h': 'Past 24 h',
  '1w':  'Past week',
  '1mo': 'Past month',
  '3mo': 'Past 3 mo',
}

export function WakeCausesCard() {
  const [range, setRange] = useState<RangeKey>('24h')
  const data = WAKE_PROCESS_DATA[range]
  const total = data.reduce((s, r) => s + r.wakes, 0)
  const maxWakes = data[0].wakes

  return (
    <section className="sw-card">
      <header className="sw-card-head">
        <span className="eyebrow">WAKE CAUSES</span>
        <select
          className="sw-card-select"
          value={range}
          onChange={e => setRange(e.target.value as RangeKey)}
        >
          {(Object.keys(WAKE_PROCESS_DATA) as RangeKey[]).map(k => (
            <option key={k} value={k}>{RANGE_LABELS[k]}</option>
          ))}
        </select>
      </header>

      <table className="sw-table sw-wake-table">
        <thead>
          <tr>
            <th style={{ width: '36%', paddingLeft: 14 }}>PROCESS</th>
            <th style={{ width: '18%', textAlign: 'right' }}>WAKES</th>
            <th style={{ width: '32%' }}>SHARE</th>
            <th style={{ width: '14%', textAlign: 'right', paddingRight: 14 }}>PEAK</th>
          </tr>
        </thead>
        <tbody>
          {data.map(row => {
            const pct = Math.round((row.wakes / total) * 100)
            const barW = Math.round((row.wakes / maxWakes) * 100)
            const hiWake = row.wakes > 200
            return (
              <tr key={row.process}>
                <td style={{ paddingLeft: 14 }}>
                  <span className="sw-mono" style={{ fontSize: 11, color: 'var(--fg-1)' }}>{row.process}</span>
                  <span className="sw-wake-pid">:{row.pid}</span>
                </td>
                <td className={'sw-tnum' + (hiWake ? ' sw-num--warn' : '')} style={{ textAlign: 'right', fontSize: 12 }}>
                  {row.wakes.toLocaleString()}
                </td>
                <td>
                  <div className="sw-wake-share">
                    <div className="sw-wake-bar-track">
                      <div
                        className="sw-wake-bar-fill"
                        style={{ width: barW + '%', background: hiWake ? 'var(--warn)' : 'var(--accent-dim)' }}
                      />
                    </div>
                    <span className="sw-wake-pct">{pct}%</span>
                  </div>
                </td>
                <td className="sw-wake-peak" style={{ textAlign: 'right', paddingRight: 14 }}>{row.peak}/hr</td>
              </tr>
            )
          })}
        </tbody>
      </table>

      <div className="sw-wake-foot">
        <span>{data.length} processes</span>
        <span>{total.toLocaleString()} total wakes</span>
      </div>
    </section>
  )
}
