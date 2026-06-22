import { describe, it, expect } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import type { TimelineSegment, TimelineWakeEvent, TimelineProcessEvent } from '@spinwatch/shared'
import { makeScale } from '../lib/timeWindow'
import { PowerStateTrack, type PowerTrackData } from './PowerStateTrack'
import { ProcessHoverProvider, useProcessHover } from '../ProcessHoverContext'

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

  it('renders a wake marker for each in-window wake event', () => {
    const wakeEvents: TimelineWakeEvent[] = [
      { at: 30, waker: 'foobar', confidence: 'high' },
      { at: 250, waker: 'offwindow', confidence: 'low' },  // outside window → skipped
    ]
    const data: PowerTrackData = { segments: [seg(0, 100, 'active')], wakeEvents }
    const { container } = render(
      <PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />,
    )
    expect(container.querySelectorAll('[data-testid="wake-marker"]')).toHaveLength(1)
  })

  it('spotlights the hovered process span by scrimming the rest', () => {
    const data: PowerTrackData = { segments: [seg(0, 100, 'active')], wakeEvents: [] }
    const proc: TimelineProcessEvent = {
      id: 1, pool: 'tank', process: 'foobar', containerName: null,
      startedAt: 40, endedAt: 60, activeSeconds: 0, readCount: 0, writeCount: 0, open: false,
    }
    function Hover() {
      const { setHovered } = useProcessHover()
      return <button onClick={() => setHovered(proc)}>hover</button>
    }
    const { container, getByText } = render(
      <ProcessHoverProvider>
        <Hover />
        <PowerStateTrack data={data} scale={scale} window={win} now={100} panelId="sda" trackId="power" />
      </ProcessHoverProvider>,
    )
    expect(container.querySelectorAll('[data-testid="power-dim"]')).toHaveLength(0)
    fireEvent.click(getByText('hover'))
    // left scrim [0,40] + right scrim [60,100]
    expect(container.querySelectorAll('[data-testid="power-dim"]')).toHaveLength(2)
  })
})
