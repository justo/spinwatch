import { useEffect, useState, type RefObject } from 'react'

// Panel-list virtualization (design §1.4 — the largest perf lever). 30 stacked
// panels don't fit on screen; ~5 are visible. An IntersectionObserver mounts a
// panel's tracks only while it is on (or near) screen; off-screen panels collapse
// to a fixed-height placeholder, so cost scales with visible panels, not total.
//
// `rootMargin` keeps a panel mounted within ~one viewport of the fold so it is
// already painted before it scrolls in. Defaults to visible in environments
// without IntersectionObserver (tests / SSR), so geometry stays deterministic and
// a single panel always renders fully.
export function usePanelVisible<T extends HTMLElement>(
  ref: RefObject<T | null>,
  rootMargin = '400px',
): boolean {
  const [visible, setVisible] = useState(true)

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[0]
        if (e) setVisible(e.isIntersecting)
      },
      { rootMargin },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [ref, rootMargin])

  return visible
}
