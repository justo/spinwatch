import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { Disk, DiskState, Tier } from '../api'
import { StateTimeline } from './StateTimeline'

function ForceSleepButton({ diskId }: { diskId: number }) {
  const [state, setState] = useState<'idle' | 'pending' | 'error'>('idle')

  async function handleClick(e: React.MouseEvent) {
    e.stopPropagation()
    setState('pending')
    try {
      await api.sleepDrive(diskId)
      setState('idle')
    } catch {
      setState('error')
      setTimeout(() => setState('idle'), 3000)
    }
  }

  return (
    <button
      onClick={handleClick}
      disabled={state === 'pending'}
      title="Force drive into standby (hdparm -y) — for testing wake attribution"
      style={{
        fontSize: 11,
        padding: '2px 8px',
        cursor: state === 'pending' ? 'wait' : 'pointer',
        opacity: state === 'pending' ? 0.5 : 1,
        color: state === 'error' ? 'var(--color-spinning)' : 'var(--color-muted)',
        background: 'transparent',
        border: '1px solid currentColor',
        borderRadius: 4,
      }}
    >
      {state === 'pending' ? 'sleeping…' : state === 'error' ? 'failed' : 'force sleep'}
    </button>
  )
}

const TIER_LABEL: Record<Tier, string> = {
  spinning:  'Spinning',
  low_power: 'Low Power',
  sleep:     'Asleep',
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return 'just now'
  if (seconds < 60)   return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
}

export type PendingState = {
  disk_id:     number
  raw_state:   string
  tier:        Tier
  recorded_at: number
}

type Props = {
  disk:          Disk
  pendingState?: PendingState
}

export function DriveCard({ disk, pendingState }: Props) {
  const [states, setStates]           = useState<DiskState[]>([])
  const [wakeTimestamps, setWakeTimes] = useState<number[]>([])
  const fetchedRef  = useRef(false)
  const lastSeenTs  = useRef(0)

  useEffect(() => {
    if (fetchedRef.current) return
    fetchedRef.current = true
    const from = Math.floor(Date.now() / 1000) - 25 * 3600
    Promise.all([
      api.getDiskStates(disk.id, { from, limit: 2000 }),
      api.getEvents({ disk_id: disk.id, limit: 500 }),
    ]).then(([s, evs]) => {
      setStates(s)
      setWakeTimes(evs.map(ev => ev.woken_at))
    })
  }, [disk.id])

  useEffect(() => {
    if (!pendingState) return
    if (pendingState.disk_id !== disk.id) return
    if (pendingState.recorded_at <= lastSeenTs.current) return
    lastSeenTs.current = pendingState.recorded_at
    setStates(prev => [...prev, {
      id:          -pendingState.recorded_at,
      disk_id:     disk.id,
      raw_state:   pendingState.raw_state,
      tier:        pendingState.tier,
      recorded_at: pendingState.recorded_at,
    }])
  }, [pendingState, disk.id])

  const tier = disk.current_tier ?? 'sleep'
  const sinceSeconds = disk.last_state_change
    ? Math.floor(Date.now() / 1000) - disk.last_state_change
    : null

  const subLabel = disk.spec_id ?? disk.model ?? disk.device

  return (
    <div className="drive-card" data-testid="drive-card">
      <div className="drive-card-header">
        <div>
          <div className="drive-name">{disk.label ?? disk.device}</div>
          <div className="drive-sub">{subLabel}</div>
        </div>
        <span className={`tier-badge ${tier}`} data-testid="tier-badge" data-tier={tier}>
          {TIER_LABEL[tier]}
        </span>
      </div>

      <div className="drive-meta">
        <span data-testid="raw-state">
          <strong>{disk.current_raw_state ?? '—'}</strong>
        </span>
        {sinceSeconds !== null && (
          <span data-testid="time-in-state">
            <strong>{formatDuration(sinceSeconds)}</strong> in state
          </span>
        )}
        <span data-testid="wake-count">
          <strong>{disk.wake_count_today}</strong> wakes today
        </span>
      </div>

      <StateTimeline states={states} wakes={wakeTimestamps} windowMinutes={15} />
      <StateTimeline states={states} wakes={wakeTimestamps} windowMinutes={120} />
      <StateTimeline states={states} wakes={wakeTimestamps} windowMinutes={1440} />

      <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end' }}>
        <ForceSleepButton diskId={disk.id} />
      </div>
    </div>
  )
}
