import { describe, it, expect, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import { useStore } from '../../store'
import { HOUR } from './lib/timeWindow'
import { CrosshairOverlay } from './CrosshairOverlay'

const win = { start: 0, end: 24 * HOUR }

function setHover(group: string, hoverTime: number | null) {
  useStore.setState((s) => ({
    views: { ...s.views, [group]: { start: win.start, end: win.end, preset: null, hoverTime, hoverOrigin: null } },
  }))
}

describe('CrosshairOverlay', () => {
  beforeEach(() => useStore.setState({ views: {} }))

  it('renders the crosshair at the hover x within the window', () => {
    setHover('g', 12 * HOUR) // centre → x = 120 of 240
    const { container } = render(<CrosshairOverlay group="g" window={win} width={240} />)
    const line = container.querySelector('[data-testid="crosshair"]') as HTMLElement
    expect(line).toBeInTheDocument()
    expect(line.style.left).toBe('120px')
  })

  it('renders nothing when there is no hover time', () => {
    setHover('g', null)
    const { container } = render(<CrosshairOverlay group="g" window={win} width={240} />)
    expect(container.querySelector('[data-testid="crosshair"]')).toBeNull()
  })

  it('renders nothing when the hover time is outside the window', () => {
    setHover('g', 48 * HOUR)
    const { container } = render(<CrosshairOverlay group="g" window={win} width={240} />)
    expect(container.querySelector('[data-testid="crosshair"]')).toBeNull()
  })
})
