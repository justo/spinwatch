import { describe, it, expect } from 'vitest'
import { createGroupController } from './TimelineGroupProvider'

const layer = () => document.createElement('div')
const pan = (el: HTMLElement) => el.style.getPropertyValue('--dtp-pan')

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

describe('createGroupController', () => {
  it('fans a drag offset out to every registered layer', async () => {
    const c = createGroupController()
    const a = layer()
    const b = layer()
    c.registerLayer(a)
    c.registerLayer(b)

    c.setDragOffset(42)
    await nextFrame()
    expect(pan(a)).toBe('42px')
    expect(pan(b)).toBe('42px')
  })

  it('resets to 0 synchronously on release (no trailing frame)', () => {
    const c = createGroupController()
    const a = layer()
    c.registerLayer(a)

    c.setDragOffset(0)
    expect(pan(a)).toBe('0px') // applied immediately, before any rAF
  })

  it('stops writing to a layer once unregistered', async () => {
    const c = createGroupController()
    const a = layer()
    const unregister = c.registerLayer(a)

    unregister()
    c.setDragOffset(99)
    await nextFrame()
    expect(pan(a)).toBe('0px') // initial seed only; never received 99
  })

  it('seeds a newly registered layer with the current offset', () => {
    const c = createGroupController()
    c.setDragOffset(0) // offset is 0 at rest
    const a = layer()
    c.registerLayer(a)
    expect(pan(a)).toBe('0px')
  })
})
