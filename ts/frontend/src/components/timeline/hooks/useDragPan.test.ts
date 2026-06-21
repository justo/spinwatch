import { describe, it, expect, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useDragPan } from './useDragPan'
import { HOUR, panWindow, type TimeWindow } from '../lib/timeWindow'

function ptr(type: string, clientX: number): Event {
  const e = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(e, { clientX, pointerId: 1, button: 0 })
  return e
}

function mount(window: TimeWindow, width: number, opts: Partial<Parameters<typeof useDragPan>[1]> = {}) {
  const onDragMove = vi.fn()
  const onPan = vi.fn()
  const onClick = vi.fn()
  const el = document.createElement('div')
  renderHook(() => useDragPan(el, { window, width, onDragMove, onPan, onClick, ...opts }))
  return { el, onDragMove, onPan, onClick }
}

const win = { start: 0, end: 24 * HOUR }

describe('useDragPan', () => {
  it('reports the pixel delta during a drag', () => {
    const { el, onDragMove } = mount(win, 240)
    el.dispatchEvent(ptr('pointerdown', 100))
    el.dispatchEvent(ptr('pointermove', 160))
    expect(onDragMove).toHaveBeenLastCalledWith(60)
  })

  it('commits a panned window on release past the threshold', () => {
    const { el, onPan, onClick } = mount(win, 240)
    el.dispatchEvent(ptr('pointerdown', 100))
    el.dispatchEvent(ptr('pointermove', 160))
    el.dispatchEvent(ptr('pointerup', 160))
    expect(onPan).toHaveBeenCalledWith(panWindow(win, 60, 240))
    expect(onClick).not.toHaveBeenCalled()
  })

  it('treats a sub-threshold press as a click, not a pan', () => {
    const { el, onPan, onClick } = mount(win, 240, { threshold: 4 })
    el.dispatchEvent(ptr('pointerdown', 100))
    el.dispatchEvent(ptr('pointermove', 102))
    el.dispatchEvent(ptr('pointerup', 102))
    expect(onPan).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledWith(102)
  })

  it('resets the transform to zero on release', () => {
    const { el, onDragMove } = mount(win, 240)
    el.dispatchEvent(ptr('pointerdown', 100))
    el.dispatchEvent(ptr('pointermove', 160))
    el.dispatchEvent(ptr('pointerup', 160))
    expect(onDragMove).toHaveBeenLastCalledWith(0)
  })
})
