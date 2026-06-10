import type { PowerState } from '../../lib/powerStates'
import { usePalette } from './context'

export function StateBadge({ state }: { state: PowerState }) {
  const palette = usePalette()
  const entry = palette[state]
  const isAwake  = state === 'awake'
  const isAsleep = state === 'asleep'
  const isNoData = state === 'nodata'
  const c = entry.color

  const bg     = isNoData ? 'transparent'
               : isAsleep ? 'var(--ink-2)'
               : `color-mix(in oklab, ${c} 22%, var(--ink-1))`
  const border = isNoData ? '1px dashed var(--ink-4)'
               : isAsleep ? '1px solid var(--ink-4)'
               : `1px solid color-mix(in oklab, ${c} 55%, var(--ink-3))`
  const txt    = isNoData ? 'var(--fg-3)' : isAsleep ? '#9AADD0' : c
  const dotBg  = isNoData ? 'var(--ink-4)' : isAsleep ? '#5C7A9A' : c

  return (
    <div className="ds-badge" style={{ background: bg, border, color: txt }}>
      <span
        className={`ds-badge__dot${isAwake ? ' is-awake' : ''}`}
        style={{ background: dotBg, boxShadow: isAwake ? `0 0 5px ${c}` : 'none' }}
      />
      {entry.label}
    </div>
  )
}
