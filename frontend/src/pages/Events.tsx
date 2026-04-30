import { useEffect, useState } from 'react'
import { api } from '../api'
import type { WakeEvent } from '../api'

function fmtTime(ts: number) {
  return new Date(ts * 1000).toLocaleString([], {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  })
}

const CONF_COLOR: Record<string, string> = {
  high:    'var(--color-spinning)',
  medium:  'var(--color-low-power)',
  low:     'var(--color-muted)',
  unknown: 'var(--color-sleep)',
}

export default function Events() {
  const [events, setEvents] = useState<WakeEvent[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    api.getEvents({ limit: 200 }).then(e => { setEvents(e); setLoading(false) })
  }, [])

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Wake Events</span>
        <span className="header-meta">{events.length} events</span>
      </div>

      <div className="page-content">
        {loading ? (
          <div className="loading">Loading…</div>
        ) : events.length === 0 ? (
          <div className="events-empty">
            <p>No wake events recorded yet.</p>
            <p style={{ marginTop: 8 }}>Events will appear here once Phase 2 (fatrace attribution) is wired in.</p>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Drive</th>
                <th>Pool</th>
                <th>Waker</th>
                <th>Container</th>
                <th>Confidence</th>
              </tr>
            </thead>
            <tbody>
              {events.map(e => (
                <tr key={e.id}>
                  <td className="table-mono">{fmtTime(e.woken_at)}</td>
                  <td>{e.label ?? e.device}</td>
                  <td><span className="pool-tag">{e.pool ?? '—'}</span></td>
                  <td className="table-mono">{e.waker_process ?? '—'}</td>
                  <td>{e.container_name ?? <span style={{ color: 'var(--color-muted)' }}>—</span>}</td>
                  <td>
                    {e.attribution_confidence ? (
                      <span style={{ color: CONF_COLOR[e.attribution_confidence] ?? 'inherit', fontSize: 12 }}>
                        {e.attribution_confidence}
                      </span>
                    ) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
