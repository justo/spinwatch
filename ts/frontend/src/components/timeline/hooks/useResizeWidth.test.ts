import { describe, it, expect } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useResizeWidth } from './useResizeWidth'

describe('useResizeWidth', () => {
  it('returns the fallback width before any measurement', () => {
    const { result } = renderHook(() => useResizeWidth(720))
    const [, width] = result.current
    expect(width).toBe(720)
  })

  it('defaults the fallback to 860', () => {
    const { result } = renderHook(() => useResizeWidth())
    expect(result.current[1]).toBe(860)
  })
})
