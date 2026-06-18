import { describe, test, expect, beforeEach } from 'vitest'
import { create } from 'zustand'
import { createDrivesSlice, type DrivesSlice } from './drivesSlice'
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice'
import { createTimelineSlice, type TimelineSlice } from './timelineSlice'

type TestState = DrivesSlice & ConnectionSlice & TimelineSlice

function makeStore() {
  return create<TestState>()((...a) => ({
    ...createDrivesSlice(...a),
    ...createConnectionSlice(...a),
    ...createTimelineSlice(...a),
  }))
}

describe('timelineSlice', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('setTrackConfig({ showSparkline: false }) — showProcessEvents stays true', () => {
    const store = makeStore()
    store.getState().setTrackConfig({ showSparkline: false })

    const { tracks } = store.getState()
    expect(tracks.showSparkline).toBe(false)
    expect(tracks.showProcessEvents).toBe(true)
  })

  test('setTrackConfig writes merged config to localStorage', () => {
    const store = makeStore()
    store.getState().setTrackConfig({ showSparkline: false })

    const raw = localStorage.getItem('spinwatch:tracks')
    expect(raw).not.toBeNull()
    const parsed = JSON.parse(raw!)
    expect(parsed.showSparkline).toBe(false)
    expect(parsed.showProcessEvents).toBe(true)
  })

  test('store initialises from existing localStorage value', () => {
    localStorage.setItem(
      'spinwatch:tracks',
      JSON.stringify({ showSparkline: false, showProcessEvents: true }),
    )

    const store = makeStore()
    const { tracks } = store.getState()
    expect(tracks.showSparkline).toBe(false)
    expect(tracks.showProcessEvents).toBe(true)
  })

  test('loadHistory() resolves without throwing', async () => {
    const store = makeStore()
    await expect(store.getState().loadHistory()).resolves.toBeUndefined()
  })
})

describe('timeline view state', () => {
  test('creates and patches a group view', () => {
    const store = makeStore()
    store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' })
    expect(store.getState().views.dashboard).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: null })
  })

  test('merges patches without dropping prior fields', () => {
    const store = makeStore()
    store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' })
    store.getState().setView('dashboard', { hoverTime: 42, hoverOrigin: { panel: 'sda', track: 'power' } })
    const v = store.getState().views.dashboard
    expect(v).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: 42 })
    expect(v.hoverOrigin).toEqual({ panel: 'sda', track: 'power' })
  })

  test('keeps groups independent', () => {
    const store = makeStore()
    store.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' })
    store.getState().setView('compare', { start: 0, end: 200, preset: '7d' })
    expect(store.getState().views.dashboard.end).toBe(100)
    expect(store.getState().views.compare.end).toBe(200)
  })
})
