import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import type { TimelineSegment } from '@spinwatch/shared'
import { makeScale } from '../lib/timeWindow'
import { PowerStateTrack, type PowerTrackData } from './PowerStateTrack'

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment =>
  ({ startedAt, endedAt, state })

const win = { start: 0, end: 100 }
const scale = makeScale(win, 100)

describe('PowerStateTrack', () => {
  it('renders one band per pixel-quantized run', () => {
    const data: PowerTrackData = { segments: [seg(0, 50, 'active'), seg(50, 100, 'sleep')], wakeEvents: [] }
    const { container } = render(
      <PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
    )
    expect(container.querySelectorAll('[data-testid="power-band"]')).toHaveLength(2)
  })

  it('paints a single unknown band when there is no data', () => {
    const data: PowerTrackData = { segments: [], wakeEvents: [] }
    const { container } = render(
      <PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
    )
    const bands = container.querySelectorAll('[data-testid="power-band"]')
    expect(bands).toHaveLength(1)
    expect(bands[0]!.getAttribute('data-state')).toBe('unknown')
  })
})
