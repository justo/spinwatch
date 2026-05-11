import { useEffect, useState } from 'react'
import { api } from '../api'
import { useTimeFormat } from '../hooks/useTimeFormat'

type Draft = {
  poll_interval_seconds:      number
  ping_interval_seconds:      number
  fatrace_enabled:            boolean
  retention_days:             number
  attribution_window_seconds: number
}

function parseDraft(cfg: Record<string, string>): Draft {
  return {
    poll_interval_seconds:      parseInt(cfg.poll_interval_seconds      ?? '30'),
    ping_interval_seconds:      parseInt(cfg.ping_interval_seconds      ?? '5'),
    fatrace_enabled:            cfg.fatrace_enabled !== 'false',
    retention_days:             parseInt(cfg.retention_days             ?? '90'),
    attribution_window_seconds: parseInt(cfg.attribution_window_seconds ?? '5'),
  }
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      <span className="toggle-track" />
      <span className="toggle-thumb" />
    </label>
  )
}

export default function Settings() {
  const [saved, setSaved]     = useState<Draft | null>(null)
  const [draft, setDraft]     = useState<Draft | null>(null)
  const [status, setStatus]   = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')

  useEffect(() => {
    api.getConfig().then(cfg => {
      const d = parseDraft(cfg)
      setSaved(d)
      setDraft(d)
    })
  }, [])

  function set<K extends keyof Draft>(key: K, val: Draft[K]) {
    setDraft(prev => prev ? { ...prev, [key]: val } : prev)
    setStatus('idle')
  }

  async function save() {
    if (!draft) return
    setStatus('saving')
    try {
      await api.patchConfig({
        poll_interval_seconds:      String(draft.poll_interval_seconds),
        ping_interval_seconds:      String(draft.ping_interval_seconds),
        fatrace_enabled:            String(draft.fatrace_enabled),
        retention_days:             String(draft.retention_days),
        attribution_window_seconds: String(draft.attribution_window_seconds),
      })
      setSaved(draft)
      setStatus('saved')
      setTimeout(() => setStatus('idle'), 2500)
    } catch {
      setStatus('error')
    }
  }

  function cancel() {
    if (saved) setDraft({ ...saved })
    setStatus('idle')
  }

  const { hour12, setHour12 } = useTimeFormat()
  const dirty = draft && saved && JSON.stringify(draft) !== JSON.stringify(saved)

  if (!draft) return <div className="loading">Loading settings…</div>

  return (
    <div>
      <div className="page-header">
        <span className="page-title">Settings</span>
      </div>

      <div className="settings-page">

        <section className="settings-section">
          <div className="settings-section-title">Display</div>

          <div className="form-row">
            <div>
              <div className="form-label">Time Format</div>
              <div className="form-label-sub">Applies to graphs, event timestamps, and debug tables</div>
            </div>
            <div className="form-control" style={{ gap: '0.5rem' }}>
              <button
                className={hour12 ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '4px 14px', fontSize: '0.8rem' }}
                onClick={() => setHour12(true)}
              >12h</button>
              <button
                className={!hour12 ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '4px 14px', fontSize: '0.8rem' }}
                onClick={() => setHour12(false)}
              >24h</button>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="settings-section-title">Polling</div>

          <div className="form-row">
            <div>
              <div className="form-label">Poll Interval</div>
              <div className="form-label-sub">How often to query each drive's power state</div>
            </div>
            <div className="form-control">
              <input
                type="number" min={5} max={300} step={5}
                className="input-number"
                value={draft.poll_interval_seconds}
                onChange={e => set('poll_interval_seconds', parseInt(e.target.value) || 30)}
              />
              <span className="input-unit">seconds</span>
            </div>
          </div>

          <div className="form-row">
            <div>
              <div className="form-label">Heartbeat Interval</div>
              <div className="form-label-sub">How often the poll loop stamps a liveness heartbeat for the sidebar indicator</div>
            </div>
            <div className="form-control">
              <input
                type="number" min={1} max={60} step={1}
                className="input-number"
                value={draft.ping_interval_seconds}
                onChange={e => set('ping_interval_seconds', parseInt(e.target.value) || 5)}
              />
              <span className="input-unit">seconds</span>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="settings-section-title">Wake Attribution</div>

          <div className="form-row">
            <div>
              <div className="form-label">Enable fatrace</div>
              <div className="form-label-sub">Track which processes wake sleeping drives</div>
            </div>
            <div className="form-control">
              <Toggle
                checked={draft.fatrace_enabled}
                onChange={v => set('fatrace_enabled', v)}
              />
            </div>
          </div>

          <div className="form-row">
            <div>
              <div className="form-label">Attribution Window</div>
              <div className="form-label-sub">Time window around a wake to search for writes</div>
            </div>
            <div className="form-control">
              <input
                type="number" min={1} max={60} step={1}
                className="input-number"
                value={draft.attribution_window_seconds}
                onChange={e => set('attribution_window_seconds', parseInt(e.target.value) || 5)}
                disabled={!draft.fatrace_enabled}
              />
              <span className="input-unit">seconds</span>
            </div>
          </div>
        </section>

        <section className="settings-section">
          <div className="settings-section-title">Data</div>

          <div className="form-row">
            <div>
              <div className="form-label">Retention Period</div>
              <div className="form-label-sub">How long to keep state history and wake events</div>
            </div>
            <div className="form-control">
              <input
                type="number" min={7} max={3650} step={1}
                className="input-number"
                style={{ width: 90 }}
                value={draft.retention_days}
                onChange={e => set('retention_days', parseInt(e.target.value) || 90)}
              />
              <span className="input-unit">days</span>
            </div>
          </div>
        </section>

        <div className="form-actions">
          <button
            className="btn-primary"
            onClick={save}
            disabled={!dirty || status === 'saving'}
          >
            {status === 'saving' ? 'Saving…' : 'Save'}
          </button>
          <button
            className="btn-secondary"
            onClick={cancel}
            disabled={!dirty}
          >
            Cancel
          </button>
          {status === 'saved' && (
            <span style={{ fontSize: 12, color: 'var(--color-spinning)', alignSelf: 'center' }}>
              Saved
            </span>
          )}
          {status === 'error' && (
            <span style={{ fontSize: 12, color: '#f87171', alignSelf: 'center' }}>
              Save failed
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
