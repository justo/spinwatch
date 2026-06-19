import { useEffect, useRef, useState, type RefObject } from 'react'

// Tracks an element's content-box width via ResizeObserver — the panel feeds it
// to makeScale so tracks paint at the real pixel width. Returns the fallback
// until the first measurement, and stays at the fallback in environments without
// ResizeObserver (tests / SSR), so geometry is still deterministic there.
export function useResizeWidth<T extends HTMLElement = HTMLDivElement>(
  fallback = 860,
): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null)
  const [width, setWidth] = useState(fallback)

  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width
      if (w && w > 0) setWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  return [ref, width]
}
