import { useEffect, useRef } from 'react'
import { makeScale, zoomWindow, MIN_SPAN, MAX_SPAN, type TimeWindow } from '../lib/timeWindow'

export interface WheelZoomOpts {
  window: TimeWindow
  width: number
  onZoom: (w: TimeWindow) => void
  /** ms of wheel delta → zoom-factor exponent. */
  sensitivity?: number
}

const LIMITS = { min: MIN_SPAN, max: MAX_SPAN }

// Cursor-anchored wheel zoom. Reads the cursor's time from the visible scale,
// accumulates rapid wheel events within a frame, and commits one rAF-throttled
// `onZoom` per frame. The commit window is the source of truth — `onZoom`
// typically writes it to the store, which re-renders with a fresh `window`.
export function useWheelZoom(
  el: HTMLElement | null,
  { window, width, onZoom, sensitivity = 0.0015 }: WheelZoomOpts,
): void {
  // Keep the latest inputs in refs so the listener (attached once) stays current.
  const live = useRef({ window, width, onZoom, sensitivity })
  useEffect(() => {
    live.current = { window, width, onZoom, sensitivity }
  })
  const pending = useRef<TimeWindow | null>(null)
  const frame = useRef(0)

  useEffect(() => {
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const { window: w, width: px, sensitivity: s } = live.current
      const rect = el.getBoundingClientRect()
      const x = e.clientX - rect.left
      const cursorT = makeScale(pending.current ?? w, px).timeAt(x)
      const factor = Math.exp(e.deltaY * s)
      pending.current = zoomWindow(pending.current ?? w, cursorT, factor, LIMITS)
      if (frame.current) return
      frame.current = requestAnimationFrame(() => {
        frame.current = 0
        const next = pending.current
        pending.current = null
        if (next) live.current.onZoom(next)
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (frame.current) cancelAnimationFrame(frame.current)
    }
  }, [el])
}
