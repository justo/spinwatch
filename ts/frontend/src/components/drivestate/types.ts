import type { PowerState } from '../../lib/powerStates'

export interface DriveSeries {
  id: number
  device: string
  label: string | null
  model: string | null
  series: PowerState[]
  current: PowerState
}

export interface WakeDot {
  eventId: number
  segment: number
  process: string | null
}

export interface PoolGroup {
  name: string
  drives: DriveSeries[]
  aggSeries: PowerState[]
  wakeDots: WakeDot[]
}
