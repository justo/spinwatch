import { test, expect } from 'vitest'
import { getTierAt, buildPoolSegments } from './StateTimeline'
import type { DiskState } from '../api'

// ── helpers ───────────────────────────────────────────────────────────────────

let _id = 0
function state(disk_id: number, recorded_at: number, tier: DiskState['tier']): DiskState {
  return { id: ++_id, disk_id, raw_state: tier, tier, recorded_at }
}

// ── getTierAt ─────────────────────────────────────────────────────────────────

test('getTierAt: empty array returns null', () => {
  expect(getTierAt([], 1000)).toBeNull()
})

test('getTierAt: ts before all states returns null', () => {
  const states = [state(1, 100, 'spinning')]
  expect(getTierAt(states, 50)).toBeNull()
})

test('getTierAt: ts exactly on a state returns that tier', () => {
  const states = [state(1, 100, 'spinning')]
  expect(getTierAt(states, 100)).toBe('spinning')
})

test('getTierAt: ts after all states returns last tier', () => {
  const states = [state(1, 100, 'spinning'), state(1, 200, 'sleep')]
  expect(getTierAt(states, 999)).toBe('sleep')
})

test('getTierAt: ts between two states returns the earlier one', () => {
  const states = [state(1, 100, 'spinning'), state(1, 300, 'sleep')]
  expect(getTierAt(states, 200)).toBe('spinning')
})

test('getTierAt: ts exactly on a mid-stream transition returns the new tier', () => {
  const states = [state(1, 100, 'spinning'), state(1, 300, 'sleep'), state(1, 500, 'spinning')]
  expect(getTierAt(states, 300)).toBe('sleep')
})

test('getTierAt: works with a single low_power state', () => {
  const states = [state(1, 200, 'low_power')]
  expect(getTierAt(states, 200)).toBe('low_power')
  expect(getTierAt(states, 400)).toBe('low_power')
})

// ── buildPoolSegments ─────────────────────────────────────────────────────────

const W = 0     // windowStart
const N = 1000  // now

test('buildPoolSegments: no disks returns empty', () => {
  expect(buildPoolSegments([], W, N)).toEqual([])
})

test('buildPoolSegments: single disk all-spinning fills whole window', () => {
  // State starts before the window — should still color from windowStart
  const disk = [state(1, W - 100, 'spinning')]
  const segs = buildPoolSegments([disk], W, N)
  expect(segs).toHaveLength(1)
  expect(segs[0]).toMatchObject({ start: W, end: N, poolTier: 'spinning' })
})

test('buildPoolSegments: single disk transitions mid-window produces two segments', () => {
  const disk = [state(1, W - 1, 'spinning'), state(1, 500, 'sleep')]
  const segs = buildPoolSegments([disk], W, N)
  expect(segs).toHaveLength(2)
  expect(segs[0]).toMatchObject({ start: W, end: 500, poolTier: 'spinning' })
  expect(segs[1]).toMatchObject({ start: 500, end: N, poolTier: 'sleep' })
})

test('buildPoolSegments: two disks same tier throughout shows that tier', () => {
  const d1 = [state(1, W - 1, 'sleep')]
  const d2 = [state(2, W - 1, 'sleep')]
  const segs = buildPoolSegments([d1, d2], W, N)
  expect(segs).toHaveLength(1)
  expect(segs[0]).toMatchObject({ start: W, end: N, poolTier: 'sleep' })
})

test('buildPoolSegments: two disks diverge → mixed segment', () => {
  const d1 = [state(1, W - 1, 'spinning')]
  const d2 = [state(2, W - 1, 'spinning'), state(2, 400, 'sleep')]
  const segs = buildPoolSegments([d1, d2], W, N)
  expect(segs).toHaveLength(2)
  expect(segs[0]).toMatchObject({ start: W, end: 400, poolTier: 'spinning' })
  expect(segs[1]).toMatchObject({ start: 400, end: N, poolTier: 'mixed' })
})

test('buildPoolSegments: disks reconverge after split', () => {
  const d1 = [state(1, W - 1, 'spinning'), state(1, 600, 'sleep')]
  const d2 = [state(2, W - 1, 'spinning'), state(2, 400, 'sleep')]
  // 0–400: both spinning; 400–600: d1 spinning / d2 sleep (mixed); 600–1000: both sleep
  const segs = buildPoolSegments([d1, d2], W, N)
  expect(segs).toHaveLength(3)
  expect(segs[0]).toMatchObject({ start: W,   end: 400, poolTier: 'spinning' })
  expect(segs[1]).toMatchObject({ start: 400, end: 600, poolTier: 'mixed' })
  expect(segs[2]).toMatchObject({ start: 600, end: N,   poolTier: 'sleep' })
})

test('buildPoolSegments: disk with no state before window start skips those intervals', () => {
  // d1 has data from the start; d2 only comes online mid-window
  const d1 = [state(1, W - 1, 'spinning')]
  const d2 = [state(2, 500, 'spinning')]
  const segs = buildPoolSegments([d1, d2], W, N)
  // 0–500: only d1 has data → skipped; 500–1000: both spinning
  expect(segs.every(s => s.start >= 500)).toBe(true)
  const last = segs[segs.length - 1]
  expect(last).toMatchObject({ start: 500, end: N, poolTier: 'spinning' })
})

test('buildPoolSegments: three disks, one always mixed', () => {
  const d1 = [state(1, W - 1, 'spinning')]
  const d2 = [state(2, W - 1, 'spinning')]
  const d3 = [state(3, W - 1, 'sleep')]
  const segs = buildPoolSegments([d1, d2, d3], W, N)
  expect(segs).toHaveLength(1)
  expect(segs[0]).toMatchObject({ poolTier: 'mixed' })
})
