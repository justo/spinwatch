import { describe, it, expect } from 'vitest'
import { TIMELINE_TRACKS } from './registry'

describe('TIMELINE_TRACKS', () => {
  it('stacks power above the axis, both always visible', () => {
    expect(TIMELINE_TRACKS.map((t) => t.id)).toEqual(['power', 'axis'])
    expect(TIMELINE_TRACKS.every((t) => t.alwaysVisible)).toBe(true)
  })
})
