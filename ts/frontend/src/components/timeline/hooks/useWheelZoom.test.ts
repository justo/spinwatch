import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useWheelZoom } from './useWheelZoom'
import { HOUR, type TimeWindow } from '../lib/timeWindow'

// Run rAF callbacks synchronously so commits are observable in-test.
beforeEach(() => vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1 }))
afterEach(() => vi.unstubAllGlobals())

function mount(window: TimeWindow, width: number, onZoom: (w: TimeWindow) => void) {
  const el = document.createElement('div')
  renderHook(() => useWheelZoom(el, { window, width, onZoom }))
  return el
}

const win = { start: 0, end: 24 * HOUR }

// happy-dom's WheelEvent ctor drops deltaY/clientX, so set them explicitly.
function wheel(deltaY: number, clientX: number): Event {
  const e = new Event('wheel', { bubbles: true, cancelable: true })
  Object.assign(e, { deltaY, clientX })
  return e
}

describe('useWheelZoom', () => {
  it('zooms out (span grows) on a positive wheel delta', () => {
    const onZoom = vi.fn()
    const el = mount(win, 240, onZoom)
    el.dispatchEvent(wheel(200, 120))
    expect(onZoom).toHaveBeenCalledTimes(1)
    const w = onZoom.mock.calls[0][0] as TimeWindow
    expect(w.end - w.start).toBeGreaterThan(24 * HOUR)
  })

  it('zooms in (span shrinks) on a negative wheel delta', () => {
    const onZoom = vi.fn()
    const el = mount(win, 240, onZoom)
    el.dispatchEvent(wheel(-200, 120))
    const w = onZoom.mock.calls[0][0] as TimeWindow
    expect(w.end - w.start).toBeLessThan(24 * HOUR)
  })

  it('anchors the zoom on the cursor position', () => {
    const onZoom = vi.fn()
    const el = mount(win, 240, onZoom) // cursor at x=60 → 25% → t = 6h
    el.dispatchEvent(wheel(-200, 60))
    const w = onZoom.mock.calls[0][0] as TimeWindow
    const f = (6 * HOUR - w.start) / (w.end - w.start)
    expect(f).toBeCloseTo(0.25, 6)
  })
})
