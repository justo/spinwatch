import { renderHook, act } from '@testing-library/react'
import { vi, test, expect, beforeEach, afterEach } from 'vitest'
import { useEventStream } from './useEventStream'

class MockEventSource {
  listeners: Record<string, Array<(e: MessageEvent) => void>> = {}
  close = vi.fn()

  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(fn)
  }

  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter(f => f !== fn)
  }

  dispatch(type: string, data: unknown) {
    const evt = { data: JSON.stringify(data) } as MessageEvent
    for (const fn of this.listeners[type] ?? []) fn(evt)
  }
}

let fakeEs: MockEventSource

beforeEach(() => {
  fakeEs = new MockEventSource()
  vi.stubGlobal('EventSource', class {
    constructor() { return fakeEs }
  })
})

afterEach(() => vi.unstubAllGlobals())

test('calls state handler when state event arrives', () => {
  const onState = vi.fn()
  renderHook(() => useEventStream({ state: onState }))
  act(() => fakeEs.dispatch('state', { disk_id: 1, state: 'standby' }))
  expect(onState).toHaveBeenCalledWith({ disk_id: 1, state: 'standby' })
})

test('calls wake handler when wake event arrives', () => {
  const onWake = vi.fn()
  renderHook(() => useEventStream({ wake: onWake }))
  // smbd is the Samba daemon — a non-containerised process that woke the drive via SMB
  act(() => fakeEs.dispatch('wake', { disk_id: 1, waker_process: 'smbd', container_name: null }))
  expect(onWake).toHaveBeenCalledWith({ disk_id: 1, waker_process: 'smbd', container_name: null })
})

test('closes EventSource on unmount', () => {
  const { unmount } = renderHook(() => useEventStream({}))
  unmount()
  expect(fakeEs.close).toHaveBeenCalled()
})
