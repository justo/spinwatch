import type { ReactNode } from 'react'

export const LABEL_W = 58

// One track row: a fixed-width uppercase label gutter, then the track. The panel
// and EmptyState share it so every track and the axis line up on the same left edge.
export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 0 }}>
      <div
        style={{
          width: LABEL_W,
          flexShrink: 0,
          paddingTop: 2,
          fontFamily: 'var(--font-mono)',
          fontSize: 8,
          letterSpacing: '0.1em',
          color: 'var(--fg-3)',
          textTransform: 'uppercase',
        }}
      >
        {label}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  )
}
