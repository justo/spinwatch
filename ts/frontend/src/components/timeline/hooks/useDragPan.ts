import { useEffect, useRef } from 'react'
import { panWindow, type TimeWindow } from '../lib/timeWindow'

export interface DragPanOpts {
  window: TimeWindow
  width: number
  /** Imperative transform feedback during the drag (px). 0 on release. */
  onDragMove: (dxPx: number) => void
  /** Commit the panned window on release past the threshold. */
  onPan: (w: TimeWindow) => void
  /** Sub-threshold press → treated as a click at this clientX. */
  onClick?: (clientX: number) => void
  /** Movement (px) below which a press is a click, not a drag. */
  threshold?: number
}

// Pointer drag → pan. During the drag the caller slides the rendered layer via
// `onDragMove(dx)` (compositor-only, no re-render); on release we commit the
// equivalent window through `onPan`. A press that never crosses `threshold` is a
// click. The commit window comes from `live` so it tracks store updates.
export function useDragPan(
  el: HTMLElement | null,
  { window, width, onDragMove, onPan, onClick, threshold = 3 }: DragPanOpts,
): void {
  const live = useRef({ window, width, onDragMove, onPan, onClick, threshold })
  useEffect(() => {
    live.current = { window, width, onDragMove, onPan, onClick, threshold }
  })
  const drag = useRef<{ startX: number; dx: number; captured: boolean } | null>(null)

  useEffect(() => {
    if (!el) return

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      // Don't capture yet: a press that never crosses the threshold is a click,
      // and capturing here would swallow the `click` event a track element needs
      // (gestures live on the container, so element clicks coexist — design §2.3).
      drag.current = { startX: e.clientX, dx: 0, captured: false }
    }
    const onMove = (e: PointerEvent) => {
      const d = drag.current
      if (!d) return
      d.dx = e.clientX - d.startX
      // Once it's unambiguously a drag, capture so it survives leaving the element.
      if (!d.captured && Math.abs(d.dx) > live.current.threshold) {
        d.captured = true
        el.setPointerCapture?.(e.pointerId)
      }
      live.current.onDragMove(d.dx)
    }
    const onUp = (e: PointerEvent) => {
      const d = drag.current
      if (!d) return
      drag.current = null
      if (d.captured) el.releasePointerCapture?.(e.pointerId)
      const { window: w, width: px, threshold: t } = live.current
      if (Math.abs(d.dx) > t) {
        live.current.onPan(panWindow(w, d.dx, px))
      } else {
        live.current.onClick?.(e.clientX)
      }
      live.current.onDragMove(0)
    }

    el.addEventListener('pointerdown', onDown as EventListener)
    el.addEventListener('pointermove', onMove as EventListener)
    el.addEventListener('pointerup', onUp as EventListener)
    return () => {
      el.removeEventListener('pointerdown', onDown as EventListener)
      el.removeEventListener('pointermove', onMove as EventListener)
      el.removeEventListener('pointerup', onUp as EventListener)
    }
  }, [el])
}
