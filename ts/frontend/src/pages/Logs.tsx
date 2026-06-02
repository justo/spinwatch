import { useEffect, useState } from 'react'
import { api } from '../api'
import type { ProbeLog } from '../api'
import { StatPill } from '../components/ui/StatPill'
import { LogViewer } from '../components/LogViewer'

const POLL_MS = 10_000
const POLL_SECONDS = POLL_MS / 1000

export default function Logs() {
  const [entries, setEntries] = useState<ProbeLog[]>([])
  const [paused, setPaused] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nextIn, setNextIn] = useState(POLL_SECONDS)

  // Fetch latest logs (oldest → newest so the freshest line sits at the bottom).
  useEffect(() => {
    let active = true
    const load = () =>
      api.getLogs({ limit: 500 })
        .then(page => { if (active) { setEntries(page.entries.slice().reverse()); setError(null) } })
        .catch(e => { if (active) setError(String(e)) })

    load()
    if (paused) return () => { active = false }

    const id = setInterval(() => { load(); setNextIn(POLL_SECONDS) }, POLL_MS)
    return () => { active = false; clearInterval(id) }
  }, [paused])

  // Countdown to the next poll.
  useEffect(() => {
    if (paused) return
    setNextIn(POLL_SECONDS)
    const id = setInterval(() => setNextIn(n => (n > 0 ? n - 1 : 0)), 1000)
    return () => clearInterval(id)
  }, [paused])

  const errorCount = entries.filter(l => l.level.toUpperCase() === 'ERROR').length

  return (
    <div className="prb-logs-page">
      {error && <div className="prb-error">Failed to load logs: {error}</div>}

      <div className="sw-stat-row">
        <StatPill label="POLL COUNT" value="?" />
        <StatPill label="ERRORS · SESSION" value={String(errorCount)} tone={errorCount > 0 ? 'alert' : undefined} />
        <StatPill label="NEXT POLL" value={paused ? '—' : String(nextIn)} unit={paused ? undefined : 's'} />
        <StatPill label="STATUS" value={paused ? 'PAUSED' : 'LIVE'} tone={paused ? 'warn' : 'ok'} />
      </div>

      <LogViewer
        entries={entries}
        paused={paused}
        onTogglePause={() => setPaused(p => !p)}
        onClear={() => setEntries([])}
      />
    </div>
  )
}
