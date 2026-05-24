import { useEffect, useState } from 'react'
import { api } from '../api'
import { Card } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { Toggle } from '../components/ui/Toggle'

type Draft = {
  smart_attrs_on_wake: boolean
}

function parseDraft(cfg: Record<string, string>): Draft {
  return {
    smart_attrs_on_wake: cfg.smart_attrs_on_wake === 'true',
  }
}

export default function ProbeSettings() {
  const [saved, setSaved]   = useState<Draft | null>(null)
  const [draft, setDraft]   = useState<Draft | null>(null)
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')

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
      await api.patchConfig({ smart_attrs_on_wake: String(draft.smart_attrs_on_wake) })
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

  const dirty = draft && saved && JSON.stringify(draft) !== JSON.stringify(saved)

  if (!draft) return <div className="loading">Loading…</div>

  return (
    <div className="sw-settings">
      <Card title="SMART Attributes">
        <div className="sw-set-row">
          <div>
            <div className="sw-set-label">Capture on Wake</div>
            <div className="sw-set-help">Read power-on hours and load cycle count from the drive after each wake event (one extra smartctl call per wake)</div>
          </div>
          <div className="sw-set-control">
            <Toggle checked={draft.smart_attrs_on_wake} onChange={v => set('smart_attrs_on_wake', v)} />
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
