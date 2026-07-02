import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../../api'
import type { WakeAttribution } from '../../api'
import { SEGMENTS } from '../../lib/powerStates'
import type { WakeDot } from './types'

type Attrs = WakeAttribution[] | 'loading' | 'error'

interface TipState {
  x: number
  y: number
  dot: WakeDot
  attrs: Attrs
}

export function WakeDots({ dots, segments = SEGMENTS }: { dots: WakeDot[]; segments?: number }) {
  const [tip, setTip] = useState<TipState | null>(null)
  const cache = useRef<Map<number, WakeAttribution[]>>(new Map())
  const tipRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = tipRef.current
    if (!el || !tip) return
    const { width } = el.getBoundingClientRect()
    const MARGIN = 8
    const vw = window.innerWidth
    const clamped = Math.max(MARGIN, Math.min(tip.x - width / 2, vw - MARGIN - width))
    el.style.left = `${clamped}px`
  }, [tip])

  const show = (e: React.MouseEvent, dot: WakeDot) => {
    const r = e.currentTarget.getBoundingClientRect()
    const base = { x: r.left + r.width / 2, y: r.top, dot }
    const cached = cache.current.get(dot.eventId)
    if (cached) {
      setTip({ ...base, attrs: cached })
      return
    }
    setTip({ ...base, attrs: 'loading' })
    api
      .getEventAttributions(dot.eventId)
      .then((a) => {
        cache.current.set(dot.eventId, a)
        setTip((t) => (t && t.dot.eventId === dot.eventId ? { ...t, attrs: a } : t))
      })
      .catch(() =>
        setTip((t) => (t && t.dot.eventId === dot.eventId ? { ...t, attrs: 'error' } : t)),
      )
  }
  const hide = () => setTip(null)

  const tooltip =
    tip &&
    createPortal(
      <div ref={tipRef} className="ds-wake-tip" style={{ left: tip.x, top: tip.y - 6 }}>
        <div className="ds-wake-tip-head">wake</div>
        {tip.attrs === 'loading' && <div className="ds-wake-tip-row ds-wake-tip-dim">loading…</div>}
        {tip.attrs === 'error' && (
          <div className="ds-wake-tip-row ds-wake-tip-dim">failed to load</div>
        )}
        {Array.isArray(tip.attrs) &&
          (tip.attrs.length === 0 ? (
            <div className="ds-wake-tip-row ds-wake-tip-dim">process not identified</div>
          ) : (
            tip.attrs.map((a) => (
              <div key={a.id} className="ds-wake-tip-row">
                <span className="ds-wake-tip-proc">{a.process_name}</span>
                {a.pid != null && <span className="ds-wake-tip-dim">#{a.pid}</span>}
                {a.container_name && <span className="ds-wake-tip-dim">{a.container_name}</span>}
                <span className={`ds-wake-tip-conf ds-wake-tip-conf--${a.confidence}`}>
                  {a.confidence}
                </span>
                {a.detail && (
                  <span className="ds-wake-tip-dim" style={{ flexBasis: '100%' }}>
                    {a.detail}
                  </span>
                )}
              </div>
            ))
          ))}
      </div>,
      document.body,
    )

  return (
    <div className="ds-wake-layer">
      {tooltip}
      {dots.map((dot, i) => (
        <div
          key={`${dot.eventId}-${i}`}
          className="ds-wake-dot"
          style={{ left: `${(dot.segment / segments) * 100}%` }}
          onMouseEnter={(e) => show(e, dot)}
          onMouseLeave={hide}
        />
      ))}
    </div>
  )
}
