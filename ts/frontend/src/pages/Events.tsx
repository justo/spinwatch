import { Fragment, useEffect, useState } from 'react'
import { api } from '../api'
import type { WakeEvent, WakeAttribution } from '../api'
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat'
import { useStore } from '../store'

const CONF_COLOR: Record<string, string> = {
  high:    'var(--tier-awake)',
  medium:  'var(--tier-low-power)',
  low:     'var(--fg-3)',
  unknown: 'var(--fg-3)',
}

function SourceBadge({ source }: { source: 'file' | 'zfs' }) {
  if (source !== 'zfs') return null
  return (
    <span
      title="Detected from ZFS pool activity, not a file access"
      style={{
        marginLeft: 6, padding: '0 6px', borderRadius: 4, fontSize: 10,
        background: 'color-mix(in oklab, var(--tier-low-power) 22%, var(--ink-2))',
        border: '1px solid color-mix(in oklab, var(--tier-low-power) 45%, transparent)',
        color: 'var(--tier-asleep-ink)',
        verticalAlign: 'middle',
      }}
    >
      ZFS
    </span>
  )
}

function AttrRow({ a }: { a: WakeAttribution }) {
  const conf = a.confidence ?? 'unknown'
  return (
    <tr style={{ background: 'var(--ink-2)' }}>
      <td style={{ paddingLeft: 32, fontSize: 12 }} colSpan={2}>
        {a.process_name}
        <SourceBadge source={a.source} />
        {a.pid ? <span style={{ color: 'var(--color-muted)', marginLeft: 4 }}>pid={a.pid}</span> : null}
        {a.enrichment_source && a.raw_process_name && a.raw_process_name !== a.process_name && (
          <span
            title={`Enriched from ${a.enrichment_source}`}
            style={{ color: 'var(--color-muted)', marginLeft: 6, fontSize: 11 }}
          >
            ← {a.raw_process_name}
          </span>
        )}
        {a.dataset && (
          <div style={{ color: 'var(--color-muted)', fontSize: 11 }}>{a.dataset}</div>
        )}
      </td>
      <td style={{ fontSize: 12 }}>{a.container_name ?? <span style={{ color: 'var(--color-muted)' }}>—</span>}</td>
      <td style={{ fontSize: 12, color: 'var(--color-muted)' }}>
        {a.container_id ? a.container_id.slice(0, 12) : '—'}
      </td>
      <td style={{ fontSize: 12 }}>{a.pool ?? '—'}</td>
      <td style={{ fontSize: 12 }}>
        {a.read_count > 0 && <span>{a.read_count}r</span>}
        {a.read_count > 0 && a.write_count > 0 && ' · '}
        {a.write_count > 0 && <span>{a.write_count}w</span>}
        {a.read_count === 0 && a.write_count === 0 && '—'}
      </td>
      <td style={{ fontSize: 12 }}>
        <span style={{ color: CONF_COLOR[conf] }}>{conf}</span>
      </td>
    </tr>
  )
}

export default function Events() {
  const { hour12 }              = useTimeFormat()
  const latestWake              = useStore(s => s.latestWakeEvent)
  const [events, setEvents]     = useState<WakeEvent[]>([])
  const [loading, setLoading]   = useState(true)
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [attrCache, setAttrCache] = useState<Record<number, WakeAttribution[]>>({})

  useEffect(() => {
    api.getEvents({ limit: 200 }).then(e => { setEvents(e); setLoading(false) })
  }, [])

  useEffect(() => {
    if (latestWake === null) return
    setEvents(prev => prev.length > 0 && prev[0].id === latestWake.id ? prev : [latestWake, ...prev])
  }, [latestWake])

  function toggle(id: number) {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(id)) { next.delete(id) } else { next.add(id) }
      return next
    })
    if (!attrCache[id]) {
      api.getEventAttributions(id).then(rows =>
        setAttrCache(prev => ({ ...prev, [id]: rows }))
      )
    }
  }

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
          </div>
        ) : (
          <div className="sw-table-wrap">
          <table className="sw-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Drive</th>
                <th>Waker / Container</th>
                <th>Container ID</th>
                <th>Pool</th>
                <th>I/O</th>
                <th>Confidence</th>
              </tr>
            </thead>
            <tbody>
              {events.map(e => {
                const isOpen = expanded.has(e.id)
                const attrs  = attrCache[e.id]
                const conf   = e.attribution_confidence ?? 'unknown'
                return (
                  <Fragment key={e.id}>
                    <tr
                      onClick={() => toggle(e.id)}
                      style={{ cursor: 'pointer', userSelect: 'none' }}
                      title="Click to expand all attributions"
                    >
                      <td className="sw-mono" style={{ fontSize: 12 }}>{fmtDatetime(e.woken_at, hour12)}</td>
                      <td title={e.disks.map(d => d.label ?? d.device).join(', ')}>
                        {e.disks.length === 0
                          ? <span style={{ color: 'var(--color-muted)' }}>—</span>
                          : e.disks.length === 1
                            ? (e.disks[0]!.label ?? e.disks[0]!.device)
                            : `${e.disks.length} drives`}
                      </td>
                      <td className="sw-mono" style={{ fontSize: 12 }}>
                        {e.container_name
                          ? <><span style={{ color: 'var(--color-muted)' }}>{e.waker_process}</span> · {e.container_name}</>
                          : (e.waker_process ?? <span style={{ color: 'var(--color-muted)' }}>—</span>)
                        }
                        {e.attribution_source === 'zfs' && <SourceBadge source="zfs" />}
                      </td>
                      <td className="sw-mono" style={{ fontSize: 12, color: 'var(--color-muted)' }}>
                        {e.container_id ? e.container_id.slice(0, 12) : '—'}
                      </td>
                      <td><span className="sw-pool-tag">{e.pool || '—'}</span></td>
                      <td>—</td>
                      <td>
                        <span style={{ color: CONF_COLOR[conf] }}>
                          {e.attribution_confidence ?? '—'}
                        </span>
                        {' '}
                        <span style={{ color: 'var(--color-muted)', fontSize: 11 }}>{isOpen ? '▲' : '▼'}</span>
                      </td>
                    </tr>
                    {isOpen && (
                      attrs === undefined ? (
                        <tr key={`${e.id}-loading`}>
                          <td colSpan={7} style={{ fontSize: 12, color: 'var(--color-muted)', paddingLeft: 32 }}>Loading…</td>
                        </tr>
                      ) : attrs.length === 0 ? (
                        <tr key={`${e.id}-empty`}>
                          <td colSpan={7} style={{ fontSize: 12, color: 'var(--color-muted)', paddingLeft: 32 }}>No attributions recorded for this wake.</td>
                        </tr>
                      ) : (
                        attrs.map(a => <AttrRow key={a.id} a={a} />)
                      )
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
          </div>
        )}
      </div>
    </div>
  )
}
