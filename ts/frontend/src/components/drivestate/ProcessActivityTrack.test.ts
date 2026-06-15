import { test, expect } from 'vitest'
import { placeSessions } from './ProcessActivityTrack'
import type { ActivitySession } from '../../api'

let _id = 0
function session(started_at: number, ended_at: number): ActivitySession {
  return {
    id: ++_id,
    process_name: 'jellyfin',
    container_id: '',
    container_name: '',
    pool: 'tank',
    dataset: 'tank/media',
    started_at,
    ended_at,
    read_count: 1,
    write_count: 0,
    sample_count: 1,
    active_seconds: 1,
    open: 0,
  }
}

const W = 1000  // windowStart
const N = 2000  // now (span 1000)

test('clamps a session to the window bounds', () => {
  const { placed } = placeSessions([session(500, 1500)], W, N)
  expect(placed.length).toBe(1)
  expect(placed[0]!.left).toBe(0)              // clamped to windowStart
  expect(placed[0]!.width).toBeCloseTo(0.5)    // 1000..1500 of a 1000 span
})

test('drops sessions entirely outside the window', () => {
  const { placed } = placeSessions([session(0, 900)], W, N)
  expect(placed.length).toBe(0)
})

test('non-overlapping sessions share a single lane', () => {
  const { placed, lanes } = placeSessions([session(1000, 1200), session(1300, 1500)], W, N)
  expect(lanes).toBe(1)
  expect(placed.every(p => p.lane === 0)).toBe(true)
})

test('overlapping sessions are packed into separate lanes', () => {
  const { placed, lanes } = placeSessions([session(1000, 1500), session(1100, 1600)], W, N)
  expect(lanes).toBe(2)
  expect(placed.map(p => p.lane).sort()).toEqual([0, 1])
})

test('an instant (zero-width) session still gets a visible minimum width', () => {
  const { placed } = placeSessions([session(1500, 1500)], W, N)
  expect(placed[0]!.width).toBeGreaterThan(0)
})
