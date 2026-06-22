import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useStore } from '../../../store'
import { useTimelineHover } from './useTimelineHover'

describe('useTimelineHover', () => {
  beforeEach(() => useStore.setState({ views: {} }))

  it('returns no hover when the group view is unseeded', () => {
    const { result } = renderHook(() => useTimelineHover('g', 'sda', 'power'))
    expect(result.current).toEqual({ time: null, isCursorHere: false, isCursorInPanel: false })
  })

  it('marks the track under the cursor as primary', () => {
    useStore.getState().setView('g', { hoverTime: 42, hoverOrigin: { panel: 'sda', track: 'power' } })
    const { result } = renderHook(() => useTimelineHover('g', 'sda', 'power'))
    expect(result.current).toEqual({ time: 42, isCursorHere: true, isCursorInPanel: true })
  })

  it('marks a sibling track in the same panel as in-panel but not primary', () => {
    useStore.getState().setView('g', { hoverTime: 42, hoverOrigin: { panel: 'sda', track: 'process' } })
    const { result } = renderHook(() => useTimelineHover('g', 'sda', 'power'))
    expect(result.current).toMatchObject({ time: 42, isCursorHere: false, isCursorInPanel: true })
  })

  it('marks another panel as neither primary nor in-panel (synced crosshair only)', () => {
    useStore.getState().setView('g', { hoverTime: 42, hoverOrigin: { panel: 'sdb', track: 'power' } })
    const { result } = renderHook(() => useTimelineHover('g', 'sda', 'power'))
    expect(result.current).toEqual({ time: 42, isCursorHere: false, isCursorInPanel: false })
  })
})
