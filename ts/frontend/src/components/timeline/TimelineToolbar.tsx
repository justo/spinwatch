import type { ReactNode } from 'react'
import { PRESETS } from './lib/timeWindow'

interface ChipProps {
  on?: boolean
  onClick?: () => void
  disabled?: boolean
  children: ReactNode
}

// Shared toolbar/range-strip button. `data-on` lights it via the accent token.
// A missing onClick renders it inert (disabled), which is how the static panel
// shows the controls before interaction is wired up (Phase 2).
export function Chip({ on, onClick, disabled, children }: ChipProps) {
  return (
    <button
      type="button"
      className="dtp-chip"
      data-on={on ? '1' : undefined}
      onClick={onClick}
      disabled={disabled ?? !onClick}
    >
      {children}
    </button>
  )
}

export interface TimelineToolbarProps {
  showSparkline: boolean
  showProcess: boolean
  activePreset: string | null
  onToggle?: (key: 'sparkline' | 'process') => void
  onPreset?: (key: string) => void
}

// Track toggles (left) + zoom presets (right). Presentational; the panel owns the
// state and passes handlers. Without handlers the chips render disabled.
export function TimelineToolbar({
  showSparkline,
  showProcess,
  activePreset,
  onToggle,
  onPreset,
}: TimelineToolbarProps) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexWrap: 'wrap',
        padding: '8px 14px',
        borderBottom: '1px solid var(--ink-3)',
      }}
    >
      <div style={{ display: 'flex', gap: 5 }}>
        <Chip on={showSparkline} onClick={onToggle && (() => onToggle('sparkline'))}>
          ≈ ACTIVITY
        </Chip>
        <Chip on={showProcess} onClick={onToggle && (() => onToggle('process'))}>
          ▦ PROCESSES
        </Chip>
      </div>
      <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
        {PRESETS.map((p) => (
          <Chip key={p.key} on={activePreset === p.key} onClick={onPreset && (() => onPreset(p.key))}>
            {p.label}
          </Chip>
        ))}
      </div>
    </div>
  )
}
