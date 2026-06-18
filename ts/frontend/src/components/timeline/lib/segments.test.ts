import { describe, it, expect } from 'vitest'
import { rawToTimelineState, buildSegments } from './segments'
import type { DiskState, Coverage } from '../../../api'

const st = (recorded_at: number, raw_state: string): DiskState =>
  ({ id: 0, disk_id: 1, raw_state, tier: 'spinning', recorded_at })
const cov = (started_at: number, effective_end: number): Coverage =>
  ({ id: 0, started_at, last_seen_at: effective_end, ended_at: effective_end, effective_end })

describe('rawToTimelineState', () => {
  it('maps raw power modes to the 5-state model', () => {
    expect(rawToTimelineState('ACTIVE')).toBe('active')
    expect(rawToTimelineState('IDLE_B')).toBe('idle')
    expect(rawToTimelineState('IDLE_C')).toBe('standby')
    expect(rawToTimelineState('STANDBY_Z')).toBe('sleep')
    expect(rawToTimelineState('SLEEP')).toBe('sleep')
    expect(rawToTimelineState('WHATEVER')).toBe('unknown')
  })
})

describe('buildSegments', () => {
  it('returns empty for no states', () => {
    expect(buildSegments([], [], 100_000)).toEqual([])
  })
  it('spans each state to the next, in ms, leaving the last ongoing', () => {
    // states at t=0s and t=50s; now=100s
    const out = buildSegments([st(0, 'ACTIVE'), st(50, 'STANDBY_Z')], [cov(0, 100)], 100_000)
    expect(out).toEqual([
      { startedAt: 0, endedAt: 50_000, state: 'active' },
      { startedAt: 50_000, endedAt: null, state: 'sleep' },
    ])
  })
  it('inserts an unknown segment over an uncovered gap', () => {
    // one state at t=0s; coverage only [0,40s]; now=100s → [40s,100s] is unknown
    const out = buildSegments([st(0, 'ACTIVE')], [cov(0, 40)], 100_000)
    expect(out).toEqual([
      { startedAt: 0, endedAt: 40_000, state: 'active' },
      { startedAt: 40_000, endedAt: null, state: 'unknown' },
    ])
  })
})
