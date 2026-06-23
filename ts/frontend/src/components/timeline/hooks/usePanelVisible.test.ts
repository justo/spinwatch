import { describe, it, expect, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { createRef } from 'react'
import { usePanelVisible } from './usePanelVisible'

type IOCallback = (entries: { isIntersecting: boolean }[]) => void

describe('usePanelVisible', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults to visible when IntersectionObserver is unavailable', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const ref = createRef<HTMLDivElement>()
    // @ts-expect-error test ref points at a detached node
    ref.current = document.createElement('div')
    const { result } = renderHook(() => usePanelVisible(ref))
    expect(result.current).toBe(true)
  })

  it('tracks the observed entry intersection state', () => {
    let cb: IOCallback = () => {}
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(c: IOCallback) {
          cb = c
        }
        observe = observe
        disconnect = disconnect
      },
    )
    const ref = createRef<HTMLDivElement>()
    // @ts-expect-error test ref points at a detached node
    ref.current = document.createElement('div')

    const { result } = renderHook(() => usePanelVisible(ref))
    expect(observe).toHaveBeenCalled()

    act(() => cb([{ isIntersecting: false }]))
    expect(result.current).toBe(false)

    act(() => cb([{ isIntersecting: true }]))
    expect(result.current).toBe(true)
  })
})
