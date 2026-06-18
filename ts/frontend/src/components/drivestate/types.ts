import type { PowerState } from '../../lib/powerStates'
import type { WakeEvent, ActivitySession, AttributionSource } from '../../api'

export interface DriveSeries {
  id: number
  device: string
  label: string | null
  model: string | null
  series: PowerState[]
  current: PowerState
  // Wake events for this drive within the window, for the Timeline event log's
  // process attribution. The Dashboard ignores this; the per-drive history page
  // matches each event against the drive's awake runs.
  wakeEvents: WakeEvent[]
}

export interface WakeDot {
  eventId: number
  segment: number
  process: string | null
  // Primary attribution source for the wake — drives the source-pill row on the
  // timeline. null/'file' wakes get no pill (file access is the default cause).
  source: AttributionSource | null
}

export interface PoolGroup {
  name: string
  drives: DriveSeries[]
  aggSeries: PowerState[]
  wakeDots: WakeDot[]
  // Continuous IO attribution sessions for this pool within the window (#84).
  // Empty unless the feature is enabled. Pool-grained, so shared by all drives.
  activity: ActivitySession[]
}
