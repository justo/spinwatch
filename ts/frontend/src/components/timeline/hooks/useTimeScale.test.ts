import { describe, it, expect } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useTimeScale } from './useTimeScale'
import { HOUR } from '../lib/timeWindow'

describe('useTimeScale', () => {
  const window = { start: 0, end: 24 * HOUR }

  it('maps the visible window edges to [offsetPx, offsetPx + width]', () => {
    const { result } = renderHook(() => useTimeScale(window, 240))
    const { scale, offsetPx } = result.current
    expect(scale.xOf(window.start)).toBeCloseTo(offsetPx, 6)
    expect(scale.xOf(window.end)).toBeCloseTo(offsetPx + 240, 6)
  })

  it('renders a layer wider than the viewport for overscan', () => {
    const { result } = renderHook(() => useTimeScale(window, 240))
    expect(result.current.layerWidth).toBeGreaterThan(240)
  })

  it('memoizes the scale across re-renders with identical inputs', () => {
    const { result, rerender } = renderHook(
      ({ w, px }) => useTimeScale(w, px),
      { initialProps: { w: window, px: 240 } },
    )
    const first = result.current.scale
    rerender({ w: window, px: 240 })
    expect(result.current.scale).toBe(first)
  })
})
