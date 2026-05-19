import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { ProbeLog } from '../api'

const LEVEL_COLOR: Record<string, string> = {
  DEBUG: 'var(--color-muted)',
  INFO:  'var(--color-text)',
  WARN:  'var(--color-low-power)',
  ERROR: 'var(--color-wake)',
}

const LEVEL_BG: Record<string, string> = {
  DEBUG: 'rgba(148,163,184,0.10)',
  INFO:  'rgba(241,245,249,0.06)',
  WARN:  'rgba(234,179,8,0.12)',
  ERROR: 'rgba(255,123,123,0.12)',
}

function LevelBadge({ level }: { level: string }) {
  const l = level.toUpperCase()
  return (
    <span style={{
      display: 'inline-block',
      fontFamily: 'ui-monospace, monospace',
      fontSize: 10,
      fontWeight: 700,
      padding: '2px 6px',
      borderRadius: 4,
      letterSpacing: '0.06em',
      background: LEVEL_BG[l] ?? 'rgba(255,255,255,0.06)',
      color: LEVEL_COLOR[l] ?? 'var(--color-muted)',
    }}>
      {l}
    </span>
  )
}

function AttrsCell({ attrs }: { attrs: Record<string, unknown> | undefined }) {
  if (!attrs || Object.keys(attrs).length === 0) {
    return <span style={{ color: 'var(--color-muted)' }}>—</span>
  }
  return (
    <span style={{ fontFamily: 'ui-monospace, monospace', fontSize: 11, color: 'var(--color-muted)' }}>
      {Object.entries(attrs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}
    </span>
  )
}

export default function Logs() {
  const [entries, setEntries]         = useState<ProbeLog[]>([])
  const [hasMore, setHasMore]         = useState(false)
  const [loading, setLoading]         = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError]             = useState<string | null>(null)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [levelFilter, setLevelFilter] = useState('')
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  function load() {
    setLoading(true)
    setError(null)
    api.getLogs({ limit: 100, level: levelFilter || undefined })
      .then(page => { setEntries(page.entries); setHasMore(page.has_more); setLoading(false) })
      .catch(e => { setError(String(e)); setLoading(false) })
  }

  function loadMore() {
    if (!hasMore || loadingMore || entries.length === 0) return
    const before = entries[entries.length - 1].time
    setLoadingMore(true)
    api.getLogs({ limit: 100, before, level: levelFilter || undefined })
      .then(page => {
        setEntries(prev => [...prev, ...page.entries])
        setHasMore(page.has_more)
        setLoadingMore(false)
      })
      .catch(e => { setError(String(e)); setLoadingMore(false) })
  }

  useEffect(() => { load() }, [levelFilter])

  useEffect(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    if (autoRefresh) timerRef.current = setInterval(load, 10_000)
    return () => { if (timerRef.current) clearInterval(timerRef.current) }
  }, [autoRefresh, levelFilter])

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Probe Logs</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <span className="header-meta">{entries.length} entries{hasMore ? '+' : ''}</span>

          <select
            value={levelFilter}
            onChange={e => setLevelFilter(e.target.value)}
            style={{
              background: 'var(--color-bg)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text)',
              borderRadius: 4,
              padding: '3px 8px',
              fontSize: 12,
            }}
          >
            <option value="">All levels</option>
            <option value="debug">Debug</option>
            <option value="info">Info</option>
            <option value="warn">Warn</option>
            <option value="error">Error</option>
          </select>

          <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }} title="Auto-refresh every 10s">
            <div className="toggle">
              <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />
              <span className="toggle-track" />
              <span className="toggle-thumb" />
            </div>
            <span style={{ fontSize: 12, color: 'var(--color-muted)' }}>Auto-refresh</span>
          </label>

          <button onClick={load} disabled={loading} style={{ fontSize: '0.8rem', padding: '3px 10px' }}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="page-content">
        {error ? (
          <div style={{ color: 'var(--color-wake)', padding: '24px 0', fontSize: 13 }}>
            Failed to load logs: {error}
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="loading">Loading…</div>
        ) : entries.length === 0 ? (
          <div className="events-empty"><p>No log entries captured yet.</p></div>
        ) : (
          <>
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 80 }}>Time</th>
                  <th style={{ width: 60 }}>Level</th>
                  <th>Message</th>
                  <th>Attrs</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry, i) => (
                  <tr key={i}>
                    <td className="table-mono" style={{ fontSize: 11, color: 'var(--color-muted)', whiteSpace: 'nowrap' }}>
                      {new Date(entry.time).toLocaleTimeString([], {
                        hour: '2-digit', minute: '2-digit', second: '2-digit',
                      })}
                    </td>
                    <td><LevelBadge level={entry.level} /></td>
                    <td style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12 }}>{entry.msg}</td>
                    <td><AttrsCell attrs={entry.attrs} /></td>
                  </tr>
                ))}
              </tbody>
            </table>

            {hasMore && (
              <div style={{ textAlign: 'center', padding: '16px 0' }}>
                <button onClick={loadMore} disabled={loadingMore} style={{ fontSize: '0.85rem', padding: '5px 16px' }}>
                  {loadingMore ? 'Loading…' : 'Load older'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
