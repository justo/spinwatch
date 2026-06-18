import { describe, it, expect } from 'vitest'
import { MIN, HOUR, DAY, makeScale, presetWindow, chooseStep, axisTicks } from './timeWindow'

describe('makeScale', () => {
  const scale = makeScale({ start: 0, end: 100 }, 200)
  it('maps time to pixels', () => {
    expect(scale.xOf(0)).toBe(0)
    expect(scale.xOf(50)).toBe(100)
    expect(scale.xOf(100)).toBe(200)
  })
  it('clamps out-of-window times', () => {
    expect(scale.xOf(-10)).toBe(0)
    expect(scale.xOf(200)).toBe(200)
  })
  it('inverts pixels to time', () => {
    expect(scale.timeAt(100)).toBe(50)
  })
})

describe('presetWindow', () => {
  it('builds a now-anchored window for a span preset', () => {
    expect(presetWindow('24h', 1_000 * DAY)).toEqual({ start: 1_000 * DAY - 24 * HOUR, end: 1_000 * DAY })
  })
  it('uses historyStart for fit', () => {
    expect(presetWindow('fit', 500, 100)).toEqual({ start: 100, end: 500 })
  })
  it('falls back to 24h for an unknown key', () => {
    const w = presetWindow('bogus', 24 * HOUR)
    expect(w.end - w.start).toBe(24 * HOUR)
  })
})

describe('chooseStep', () => {
  it('picks the smallest step >= ideal spacing', () => {
    expect(chooseStep(24 * HOUR, 6)).toBe(6 * HOUR)   // ideal 4h → 6h
    expect(chooseStep(HOUR, 6)).toBe(10 * MIN)        // ideal 10m → 10m
    expect(chooseStep(30 * DAY, 6)).toBe(7 * DAY)     // ideal 5d → 7d
  })
})

describe('axisTicks', () => {
  it('returns ticks spaced by the chosen step within the window', () => {
    const ticks = axisTicks(0, 24 * HOUR, 6)
    const step = chooseStep(24 * HOUR, 6)
    expect(ticks.length).toBeGreaterThan(0)
    for (const t of ticks) expect(t.t % step).toBe(0)
    expect(ticks.every(t => t.t >= 0 && t.t <= 24 * HOUR)).toBe(true)
  })
})
