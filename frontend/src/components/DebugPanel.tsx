import { useEffect, useState } from 'react'

const ENDPOINTS = ['/api/disks', '/api/daemon', '/api/config', '/api/events', '/api/stats']

export function DebugPanel() {
  const [data, setData] = useState<Record<string, unknown>>({})
  const [loading, setLoading] = useState(false)
  const [ts, setTs] = useState<string>('')

  const refresh = async () => {
    setLoading(true)
    const results = await Promise.all(
      ENDPOINTS.map(ep => fetch(ep).then(r => r.json()).catch(e => ({ error: String(e) })))
    )
    setData(Object.fromEntries(ENDPOINTS.map((ep, i) => [ep, results[i]])))
    setTs(new Date().toISOString())
    setLoading(false)
  }

  useEffect(() => { refresh() }, [])

  return (
    <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid #333' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '0.75rem' }}>
        <strong style={{ fontSize: '0.85rem' }}>DB Dump</strong>
        <button onClick={refresh} disabled={loading} style={{ fontSize: '0.75rem', padding: '2px 8px' }}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        {ts && <span style={{ fontSize: '0.7rem', color: '#888' }}>as of {ts}</span>}
      </div>
      <pre style={{
        fontSize: '0.72rem',
        lineHeight: 1.5,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-all',
        background: '#111',
        padding: '1rem',
        borderRadius: '4px',
        maxHeight: '60vh',
        overflowY: 'auto',
      }}>
        {JSON.stringify(data, null, 2)}
      </pre>
    </div>
  )
}
