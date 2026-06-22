import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import {
  TimelineInteractionProvider,
  useTimelineInteractions,
  type TimelineEvent,
} from './useTimelineInteractions'

function Emitter({ ev }: { ev: TimelineEvent }) {
  const { emit } = useTimelineInteractions()
  return <button onClick={() => emit(ev)}>go</button>
}

const ev: TimelineEvent = { trackId: 'process', panelId: 'sda', datum: { id: 1 }, kind: 'click' }

describe('useTimelineInteractions', () => {
  it('forwards emitted events to the provider handler', () => {
    const onEmit = vi.fn()
    render(
      <TimelineInteractionProvider onEmit={onEmit}>
        <Emitter ev={ev} />
      </TimelineInteractionProvider>,
    )
    fireEvent.click(screen.getByText('go'))
    expect(onEmit).toHaveBeenCalledWith(ev)
  })

  it('is a no-op outside a provider (does not throw)', () => {
    render(<Emitter ev={ev} />)
    expect(() => fireEvent.click(screen.getByText('go'))).not.toThrow()
  })
})
