import { describe, it, expect } from 'vitest'
import { sparkBars } from './sparkline'

const ev = (startedAt: number, endedAt: number | null) => ({ startedAt, endedAt })
const win = { start: 0, end: 100 }

describe('sparkBars', () => {
  it('returns no bars when there is no activity', () => {
    expect(sparkBars([], win, 30, 100)).toEqual([])
  })

  it('fills every column for a session covering the whole window', () => {
    const bars = sparkBars([ev(0, 100)], win, 30, 100, 3)  // 10 cols
    expect(bars).toHaveLength(10)
    expect(bars.every((b) => b.h === 1)).toBe(true)
    expect(bars[0]!.x).toBe(0)
    expect(bars[9]!.x).toBeCloseTo(27)
  })

  it('treats an open session (endedAt null) as running to now', () => {
    const bars = sparkBars([ev(50, null)], win, 30, 100, 3)  // covers right half
    expect(bars.length).toBeGreaterThan(0)
    expect(bars.every((b) => b.x >= 15)).toBe(true)
  })

  it('normalizes height to the busiest bucket (concurrency)', () => {
    // two sessions overlap on the left half (px < 15), one on the right (px >= 15)
    const bars = sparkBars([ev(0, 100), ev(0, 50)], win, 30, 100, 3)
    const left = bars[0]!               // px 0 → both sessions overlap
    const right = bars[bars.length - 1]! // last bucket → only the full-window session
    expect(left.h).toBe(1)             // 2 overlapping → max
    expect(right.h).toBeCloseTo(0.5)   // 1 overlapping → half
  })

  it('ignores sessions entirely outside the window', () => {
    expect(sparkBars([ev(-50, -10), ev(200, 300)], win, 30, 100)).toEqual([])
  })
})
