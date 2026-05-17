import { describe, test, expect, beforeEach, vi } from 'vitest'
import { create } from 'zustand'
import { createDrivesSlice, type DrivesSlice } from './drivesSlice'
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice'
import { createTimelineSlice, type TimelineSlice } from './timelineSlice'
import { api } from '../api'
import type { Disk } from '../api'

vi.mock('../api', () => ({ api: { getDisks: vi.fn() } }))

type TestState = DrivesSlice & ConnectionSlice & TimelineSlice

function makeStore() {
  return create<TestState>()((...a) => ({
    ...createDrivesSlice(...a),
    ...createConnectionSlice(...a),
    ...createTimelineSlice(...a),
  }))
}

const minimalDisk = (overrides: Partial<Disk> & { id: number }): Disk => ({
  id: 0,
  device: '/dev/sda',
  label: null,
  pool: null,
  model: null,
  serial: null,
  spec_id: null,
  current_raw_state: null,
  current_tier: null,
  last_state_change: null,
  wake_count_today: 0,
  wake_count_7d: 0,
  ...overrides,
})

describe('drivesSlice', () => {
  let store: ReturnType<typeof makeStore>

  beforeEach(() => {
    store = makeStore()
  })

  test('setDrives([disk1, disk2]) — drives keyed by id, lastUpdated is a Date', () => {
    const disk1 = minimalDisk({ id: 1, device: '/dev/sda' })
    const disk2 = minimalDisk({ id: 2, device: '/dev/sdb' })

    store.getState().setDrives([disk1, disk2])

    const { drives, lastUpdated } = store.getState()
    expect(drives[1]).toEqual(disk1)
    expect(drives[2]).toEqual(disk2)
    expect(Object.keys(drives)).toHaveLength(2)
    expect(lastUpdated).toBeInstanceOf(Date)
  })

  test('setDrives([]) — drives becomes {}, lastUpdated still set', () => {
    const disk1 = minimalDisk({ id: 1 })
    store.getState().setDrives([disk1])
    store.getState().setDrives([])

    const { drives, lastUpdated } = store.getState()
    expect(drives).toEqual({})
    expect(lastUpdated).toBeInstanceOf(Date)
  })

  test('updateDrive — label updated, other fields unchanged, lastUpdated set', () => {
    const disk = minimalDisk({ id: 10, device: '/dev/sdc', pool: 'tank' })
    store.getState().setDrives([disk])

    store.getState().updateDrive({ id: 10, label: 'renamed' })

    const { drives, lastUpdated } = store.getState()
    expect(drives[10].label).toBe('renamed')
    expect(drives[10].device).toBe('/dev/sdc')
    expect(drives[10].pool).toBe('tank')
    expect(lastUpdated).toBeInstanceOf(Date)
  })

  test('updateDrive with unknown id — no crash, drives map unchanged', () => {
    const disk = minimalDisk({ id: 5 })
    store.getState().setDrives([disk])
    const drivesBefore = store.getState().drives

    expect(() => store.getState().updateDrive({ id: 999 })).not.toThrow()

    expect(store.getState().drives).toEqual(drivesBefore)
  })

  test('loadDrives() — mocked api.getDisks populates drives', async () => {
    const testDisk = minimalDisk({ id: 42, device: '/dev/sdd' })
    vi.mocked(api.getDisks).mockResolvedValueOnce([testDisk])

    await store.getState().loadDrives()

    const { drives } = store.getState()
    expect(drives[42]).toEqual(testDisk)
  })
})
