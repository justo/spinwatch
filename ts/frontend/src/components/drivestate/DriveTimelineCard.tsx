import { useMemo } from 'react'
import type { Palette } from '../../lib/powerStates'
import type { PowerState } from '../../lib/powerStates'
import { calcStats } from '../../lib/bucketize'
import { buildEvents } from '../../lib/timelineEvents'
import type { DriveSeries } from './types'
import type { ActivitySession } from '../../api'
import { TimelineBar } from './TimelineBar'
import { TimeAxis } from './TimeAxis'
import { StateBadge } from './StateBadge'
import { EventLog } from './EventLog'
import { ProcessActivityTrack } from './ProcessActivityTrack'

// Dot colour for the current state — asleep/nodata read better in a muted ink
// than their raw timeline fill, matching the badges elsewhere in the UI.
function dotColor(state: PowerState, palette: Palette): string {
  if (state === 'asleep') return 'var(--tier-asleep-ink)'
  if (state === 'nodata') return 'var(--fg-3)'
  return palette[state].color
}

function Caret({ open }: { open: boolean }) {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" className="tlx-caret" style={{ transform: open ? 'rotate(90deg)' : 'none' }}>
      <path d="M4 2.5L8 6L4 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

interface DriveTimelineCardProps {
  drive: DriveSeries
  palette: Palette
  windowStart: number
  now: number
  open: boolean
  onToggle: () => void
  // Continuous IO attribution sessions for this drive's pool (#84), rendered as
  // a process-activity track under the power-state band when the track is on.
  activity?: ActivitySession[]
  showActivity?: boolean
}

// One drive's 24h history: an always-visible state timeline plus a collapsible
// chronological event log. Header toggles the log; the timeline stays put.
export function DriveTimelineCard({ drive, palette, windowStart, now, open, onToggle, activity, showActivity }: DriveTimelineCardProps) {
  const events = useMemo(() => buildEvents(drive.series), [drive.series])
  const stats = useMemo(() => calcStats(drive.series), [drive.series])
  const cur = drive.current

  return (
    <div className="tlx-drive">
      <header className="tlx-drive__head" onClick={onToggle}>
        <Caret open={open} />
        <span
          className={`tlx-dot${cur === 'awake' ? ' is-awake' : ''}`}
          style={{ background: dotColor(cur, palette) }}
        />
        <span className="tlx-dev">{drive.label ?? drive.device}</span>
        {drive.model && <span className="tlx-model">{drive.model}</span>}
        <div className="tlx-head-right">
          <span>asleep <b>{stats.asleepPct}%</b></span>
          <span>wakes <b style={stats.wakes > 10 ? { color: 'var(--warn)' } : undefined}>{stats.wakes}</b></span>
          <StateBadge state={cur} />
        </div>
      </header>

      <div className="tlx-timeline">
        <TimelineBar series={drive.series} height={18} />
        {showActivity && activity && activity.length > 0 && (
          <ProcessActivityTrack sessions={activity} windowStart={windowStart} now={now} />
        )}
        <TimeAxis />
      </div>

      {open && (
        <EventLog
          events={events}
          wakeEvents={drive.wakeEvents}
          windowStart={windowStart}
          now={now}
        />
      )}
    </div>
  )
}
