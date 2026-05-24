import { useEffect, useState } from 'react'
import { api } from '../api'
import { useTimeFormat } from '../hooks/useTimeFormat'
import { Card } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { Toggle } from '../components/ui/Toggle'

type Draft = {
  poll_interval_seconds:      number
  ping_interval_seconds:      number
  fatrace_enabled:            boolean
  retention_days:             number
  attribution_window_seconds: number
  smart_attrs_on_wake:        boolean
}

function parseDraft(cfg: Record<string, string>): Draft {
  return {
    poll_interval_seconds:      parseInt(cfg.poll_interval_seconds      ?? '30'),
    ping_interval_seconds:      parseInt(cfg.ping_interval_seconds      ?? '5'),
    fatrace_enabled:            cfg.fatrace_enabled !== 'false',
    retention_days:             parseInt(cfg.retention_days             ?? '90'),
    attribution_window_seconds: parseInt(cfg.attribution_window_seconds ?? '5'),
    smart_attrs_on_wake:        cfg.smart_attrs_on_wake === 'true',
  }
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
        smart_attrs_on_wake:        String(draft.smart_attrs_on_wake),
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
    <div className="sw-settings">
      <Card title="Display">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Time Format</div>
            <div className="sw-set-help">Applies to graphs, event timestamps, and debug tables</div>
          </div>
          <div className="sw-set-control">
            <Button variant={hour12 ? 'primary' : 'secondary'} onClick={() => setHour12(true)}>12h</Button>
            <Button variant={!hour12 ? 'primary' : 'secondary'} onClick={() => setHour12(false)}>24h</Button>
          </div>
        </div>
      </Card>

      <Card title="Polling">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Poll Interval</div>
            <div className="sw-set-help">How often to query each drive's power state</div>
          </div>
          <div className="sw-set-control">
            <input
              type="number" min={5} max={300} step={5}
              className="sw-input"
              value={draft.poll_interval_seconds}
              onChange={e => set('poll_interval_seconds', parseInt(e.target.value) || 30)}
            />
            <span className="sw-unit">seconds</span>
          </div>
        </div>

        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Heartbeat Interval</div>
            <div className="sw-set-help">How often the poll loop stamps a liveness heartbeat for the sidebar indicator</div>
          </div>
          <div className="sw-set-control">
            <input
              type="number" min={1} max={60} step={1}
              className="sw-input"
              value={draft.ping_interval_seconds}
              onChange={e => set('ping_interval_seconds', parseInt(e.target.value) || 5)}
            />
            <span className="sw-unit">seconds</span>
          </div>
        </div>
      </Card>

      <Card title="Probe">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">SMART Attributes on Wake</div>
            <div className="sw-set-help">Read power-on hours and load cycle count from the drive after each wake event (one extra smartctl call per wake)</div>
          </div>
          <div className="sw-set-control">
            <Toggle checked={draft.smart_attrs_on_wake} onChange={v => set('smart_attrs_on_wake', v)} />
          </div>
        </div>
      </Card>

      <Card title="Wake Attribution">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Enable fatrace</div>
            <div className="sw-set-help">Track which processes wake sleeping drives</div>
          </div>
          <div className="sw-set-control">
            <Toggle checked={draft.fatrace_enabled} onChange={v => set('fatrace_enabled', v)} />
          </div>
        </div>

        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Attribution Window</div>
            <div className="sw-set-help">Time window around a wake to search for writes</div>
          </div>
          <div className="sw-set-control">
            <input
              type="number" min={1} max={60} step={1}
              className="sw-input"
              value={draft.attribution_window_seconds}
              onChange={e => set('attribution_window_seconds', parseInt(e.target.value) || 5)}
              disabled={!draft.fatrace_enabled}
            />
            <span className="sw-unit">seconds</span>
          </div>
        </div>
      </Card>

      <Card title="Data">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Retention Period</div>
            <div className="sw-set-help">How long to keep state history and wake events</div>
          </div>
          <div className="sw-set-control">
            <input
              type="number" min={7} max={3650} step={1}
              className="sw-input"
              value={draft.retention_days}
              onChange={e => set('retention_days', parseInt(e.target.value) || 90)}
            />
            <span className="sw-unit">days</span>
          </div>
        </div>
      </Card>

      <div className="sw-set-actions">
        <Button variant="primary" onClick={save} disabled={!dirty || status === 'saving'}>
          {status === 'saving' ? 'Saving…' : 'Save'}
        </Button>
        <Button variant="secondary" onClick={cancel} disabled={!dirty}>Cancel</Button>
        {status === 'saved' && <span className="sw-set-status sw-set-status--ok">Saved</span>}
        {status === 'error' && <span className="sw-set-status sw-set-status--alert">Save failed</span>}
      </div>
    </div>
  )
}
