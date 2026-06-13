import { test, expect } from 'vitest'
import { buildEvents, segmentToTime, fmtSegDuration } from './timelineEvents'
import type { PowerState } from './powerStates'

// ── buildEvents ─────────────────────────────────────────────────────────────

test('buildEvents: empty series yields no events', () => {
  expect(buildEvents([])).toEqual([])
})

test('buildEvents: single uniform run', () => {
  const series: PowerState[] = ['asleep', 'asleep', 'asleep']
  expect(buildEvents(series)).toEqual([{ start: 0, len: 3, state: 'asleep' }])
})

test('buildEvents: run-length-encodes transitions in order', () => {
  const series: PowerState[] = ['nodata', 'asleep', 'asleep', 'awake', 'lowpower', 'lowpower']
  expect(buildEvents(series)).toEqual([
    { start: 0, len: 1, state: 'nodata' },
    { start: 1, len: 2, state: 'asleep' },
    { start: 3, len: 1, state: 'awake' },
    { start: 4, len: 2, state: 'lowpower' },
  ])
})

test('buildEvents: adjacent equal states coalesce into one event', () => {
  const series: PowerState[] = ['awake', 'awake', 'awake']
  expect(buildEvents(series)).toEqual([{ start: 0, len: 3, state: 'awake' }])
})

// ── segmentToTime ─────────────────────────────────────────────────────────────

test('segmentToTime: segment 0 is the window start', () => {
  expect(segmentToTime(0, 1000, 1000 + 240 * 60, 240)).toBe(1000)
})

test('segmentToTime: maps the left edge of a segment', () => {
  // 240 segments over 24h → 360s per segment. Segment 10 starts at +3600s.
  const windowStart = 0
  const now = 240 * 360
  expect(segmentToTime(10, windowStart, now, 240)).toBe(3600)
})

// ── fmtSegDuration ──────────────────────────────────────────────────────────

test('fmtSegDuration: sub-hour renders minutes', () => {
  // 360s/segment → 5 segments = 30m.
  expect(fmtSegDuration(5, 0, 240 * 360, 240)).toBe('30m')
})

test('fmtSegDuration: whole hours drop the minute part', () => {
  // 10 segments = 3600s = 1h.
  expect(fmtSegDuration(10, 0, 240 * 360, 240)).toBe('1h')
})

test('fmtSegDuration: hours and minutes are zero-padded', () => {
  // 11 segments = 3960s = 1h06m.
  expect(fmtSegDuration(11, 0, 240 * 360, 240)).toBe('1h06m')
})
