import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { TimelineSegment } from '@spinwatch/shared'
import { useStore } from '../../store'
import { HOUR } from './lib/timeWindow'
import { DriveTimelinePanel } from './DriveTimelinePanel'

const NOW = 1_000 * HOUR
const win = { start: NOW - 24 * HOUR, end: NOW }

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment =>
  ({ startedAt, endedAt, state })

function seed(serial: string, segments: TimelineSegment[]) {
  useStore.setState((s) => ({ history: { ...s.history, [serial]: { segments, wakeEvents: [] } } }))
}

describe('DriveTimelinePanel', () => {
  beforeEach(() => useStore.setState({ history: {} }))

  const props = { dev: '/dev/sda', pool: 'tank', model: 'WDC WD4003FFBX', size: '3.6T', window: win, now: NOW }

  it('renders header, power bands and the axis for a drive with history', () => {
    seed('SDA-1', [seg(NOW - 24 * HOUR, NOW - 2 * HOUR, 'sleep'), seg(NOW - 2 * HOUR, null, 'active')])
    const { container } = render(<DriveTimelinePanel serial="SDA-1" {...props} />)

    expect(screen.getByText('/dev/sda')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-testid="power-band"]').length).toBeGreaterThan(0)
    expect(container.querySelectorAll('[data-testid="axis-tick"]').length).toBeGreaterThan(0)
  })

  it('renders the EmptyState when the drive has no history', () => {
    const { container } = render(<DriveTimelinePanel serial="SDA-MISSING" {...props} />)
    expect(screen.getByText('no history yet')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-testid="power-band"]')).toHaveLength(0)
  })
})
