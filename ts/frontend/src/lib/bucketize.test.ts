import { describe, it, expect } from 'vitest'
import { bucketizeStates, aggregatePool, calcStats, timeToSegment } from './bucketize'
import type { PowerState } from './powerStates'
import type { DiskState } from '../api'

function mkState(recorded_at: number, tier: DiskState['tier']): DiskState {
  return { id: 0, disk_id: 1, raw_state: tier, tier, recorded_at }
}

describe('bucketizeStates', () => {
  it('returns all nodata for no states', () => {
    const out = bucketizeStates([], 0, 100, 10)
    expect(out).toEqual(Array(10).fill('nodata'))
  })

  it('fills the window with a single carried-forward state', () => {
    const out = bucketizeStates([mkState(0, 'spinning')], 0, 100, 10)
    expect(out).toEqual(Array(10).fill('awake'))
  })

  it('marks segments before the first state as nodata', () => {
    // First state at t=50, window [0,100], 10 segments (midpoints 5,15,...,95)
    const out = bucketizeStates([mkState(50, 'sleep')], 0, 100, 10)
    expect(out.slice(0, 5)).toEqual(Array(5).fill('nodata'))
    expect(out.slice(5)).toEqual(Array(5).fill('asleep'))
  })

  it('maps tiers to power states and follows transitions', () => {
    const out = bucketizeStates(
      [mkState(0, 'sleep'), mkState(50, 'spinning'), mkState(80, 'low_power')],
      0, 100, 10,
    )
    // midpoints: 5..45 asleep, 55..75 awake, 85..95 lowpower
    expect(out).toEqual([
      'asleep', 'asleep', 'asleep', 'asleep', 'asleep',
      'awake', 'awake', 'awake',
      'lowpower', 'lowpower',
    ] satisfies PowerState[])
  })
})

describe('aggregatePool', () => {
  it('takes the highest-activity state per segment', () => {
    const a: PowerState[] = ['asleep', 'awake', 'nodata']
    const b: PowerState[] = ['lowpower', 'asleep', 'asleep']
    expect(aggregatePool([a, b], 3)).toEqual(['lowpower', 'awake', 'asleep'])
  })

  it('returns nodata when no drives', () => {
    expect(aggregatePool([], 3)).toEqual(['nodata', 'nodata', 'nodata'])
  })
})

describe('calcStats', () => {
  it('counts asleep percentage and wake transitions', () => {
    const series: PowerState[] = ['asleep', 'awake', 'awake', 'asleep', 'awake']
    const { asleepPct, wakes } = calcStats(series)
    expect(asleepPct).toBe(40) // 2 of 5
    expect(wakes).toBe(2)      // two transitions into awake
  })

  it('counts a leading awake as a wake', () => {
    expect(calcStats(['awake', 'asleep']).wakes).toBe(1)
  })
})

describe('timeToSegment', () => {
  it('maps timestamps to segment indices', () => {
    expect(timeToSegment(0, 0, 100, 10)).toBe(0)
    expect(timeToSegment(95, 0, 100, 10)).toBe(9)
    expect(timeToSegment(100, 0, 100, 10)).toBe(9)
  })
  it('returns null outside the window', () => {
    expect(timeToSegment(-1, 0, 100, 10)).toBeNull()
    expect(timeToSegment(101, 0, 100, 10)).toBeNull()
  })
})
