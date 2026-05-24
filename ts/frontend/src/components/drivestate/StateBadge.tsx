import type { PowerState } from '../../lib/powerStates'
import { usePalette } from './context'
import { DiskIcon } from './DiskIcon'

export function StateBadge({ state }: { state: PowerState }) {
  const palette = usePalette()
  const entry = palette[state]
  const labelColor =
    state === 'nodata' ? 'var(--fg-3)' :
    state === 'asleep' ? '#9AADD0' :
    entry.color

  return (
    <div className="ds-badge" style={{ color: labelColor }}>
      <DiskIcon state={state} size={14} />
      {entry.label}
    </div>
  )
}
