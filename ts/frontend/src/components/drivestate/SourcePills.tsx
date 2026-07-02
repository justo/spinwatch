import type { AttributionSource } from '../../api'
import { SEGMENTS } from '../../lib/powerStates'
import type { WakeDot } from './types'

// A wake's primary cause source, shown as a small pill on its own timeline row so
// non-file wakes (ZFS maintenance, txg flushes, host-daemon journal activity) are
// visible at a glance alongside the state bar. 'file' wakes get no pill — a
// userspace file access is the default, unremarkable cause.
const SOURCE_PILL: Record<
  Exclude<AttributionSource, 'file'>,
  { label: string; title: string; color: string }
> = {
  zfs: {
    label: 'ZFS',
    title: 'ZFS pool maintenance (scrub/resilver/trim)',
    color: 'var(--accent-dim, #5a7)',
  },
  txg: {
    label: 'TXG',
    title: 'ZFS transaction-group flush of pending writes',
    color: 'var(--warn, #c93)',
  },
  journal: {
    label: 'JRNL',
    title: 'Host-daemon activity in the system journal',
    color: 'var(--tier-low-power, #b98)',
  },
}

function isPillSource(s: AttributionSource | null): s is Exclude<AttributionSource, 'file'> {
  return s === 'zfs' || s === 'txg' || s === 'journal'
}

export function SourcePills({ dots, segments = SEGMENTS }: { dots: WakeDot[]; segments?: number }) {
  const pills = dots.filter((d) => isPillSource(d.source))
  if (pills.length === 0) return null

  return (
    <div className="ds-source-layer" style={{ position: 'relative', height: 14, margin: '2px 0' }}>
      {pills.map((dot, i) => {
        const meta = SOURCE_PILL[dot.source as Exclude<AttributionSource, 'file'>]
        return (
          <span
            key={`${dot.eventId}-${i}`}
            title={meta.title}
            style={{
              position: 'absolute',
              left: `${(dot.segment / segments) * 100}%`,
              transform: 'translateX(-50%)',
              padding: '0 4px',
              borderRadius: 3,
              fontSize: 8,
              lineHeight: '12px',
              letterSpacing: '0.04em',
              fontFamily: 'var(--font-mono)',
              whiteSpace: 'nowrap',
              background: `color-mix(in oklab, ${meta.color} 28%, var(--ink-2))`,
              border: `1px solid color-mix(in oklab, ${meta.color} 55%, transparent)`,
              color: 'var(--fg-1)',
            }}
          >
            {meta.label}
          </span>
        )
      })}
    </div>
  )
}
