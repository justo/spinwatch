import { describe, it, expect } from 'vitest'
import { pickTrackByOffset, type TrackBox } from './trackHit'

const box = (id: string, top: number, h: number): TrackBox => ({
  offsetTop: top,
  offsetHeight: h,
  getAttribute: (n) => (n === 'data-track-id' ? id : null),
})

// process(0..40) | sparkline(46..70 with a 6px gap) | power(76..102) | axis(108..128)
const rows = [box('process', 0, 40), box('sparkline', 46, 24), box('power', 76, 26), box('axis', 108, 20)]

describe('pickTrackByOffset', () => {
  it('returns the id of the row whose band contains y', () => {
    expect(pickTrackByOffset(rows, 10)).toBe('process')
    expect(pickTrackByOffset(rows, 80)).toBe('power')
    expect(pickTrackByOffset(rows, 120)).toBe('axis')
  })

  it('is inclusive at the top edge and exclusive at the bottom', () => {
    expect(pickTrackByOffset(rows, 76)).toBe('power') // top edge of power
    expect(pickTrackByOffset(rows, 102)).toBe(null) // bottom edge (next row starts at 108)
  })

  it('returns null when y falls in a gap or off the stack', () => {
    expect(pickTrackByOffset(rows, 43)).toBe(null) // 40..46 gap
    expect(pickTrackByOffset(rows, 500)).toBe(null)
    expect(pickTrackByOffset([], 10)).toBe(null)
  })
})
