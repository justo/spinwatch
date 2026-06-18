import { describe, it, expect } from 'vitest'
import { quantizeBands } from './bands'
import type { TimelineSegment } from '@spinwatch/shared'

const seg = (startedAt: number, endedAt: number | null, state: TimelineSegment['state']): TimelineSegment =>
  ({ startedAt, endedAt, state })

describe('quantizeBands', () => {
  it('returns one unknown band when there are no segments', () => {
    expect(quantizeBands([], { start: 0, end: 100 }, 10, 100))
      .toEqual([{ x: 0, w: 10, state: 'unknown' }])
  })

  it('returns one full-width band for a single covering segment', () => {
    expect(quantizeBands([seg(0, 100, 'active')], { start: 0, end: 100 }, 10, 100))
      .toEqual([{ x: 0, w: 10, state: 'active' }])
  })

  it('splits into bands at a state boundary, bounded by width', () => {
    const out = quantizeBands(
      [seg(0, 50, 'active'), seg(50, 100, 'sleep')],
      { start: 0, end: 100 }, 10, 100,
    )
    expect(out).toEqual([
      { x: 0, w: 5, state: 'active' },
      { x: 5, w: 5, state: 'sleep' },
    ])
  })

  it('treats an ongoing segment (endedAt null) as ending at now', () => {
    const out = quantizeBands([seg(0, null, 'active')], { start: 0, end: 100 }, 10, 100)
    expect(out).toEqual([{ x: 0, w: 10, state: 'active' }])
  })

  it('never emits more bands than pixels of width', () => {
    const segs = Array.from({ length: 500 }, (_, i) =>
      seg(i * 2, i * 2 + 2, i % 2 ? 'active' : 'sleep'))
    const out = quantizeBands(segs, { start: 0, end: 1000 }, 50, 1000)
    expect(out.length).toBeLessThanOrEqual(50)
  })
})
