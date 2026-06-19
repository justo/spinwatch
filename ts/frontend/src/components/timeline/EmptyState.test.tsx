import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DAY } from './lib/timeWindow'
import { EmptyState } from './EmptyState'

describe('EmptyState', () => {
  it('renders the caption over an axis', () => {
    const { container } = render(<EmptyState window={{ start: 0, end: DAY }} width={660} now={DAY} />)
    expect(screen.getByText('no history yet')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-testid="axis-tick"]').length).toBeGreaterThan(0)
  })

  it('accepts a custom message', () => {
    render(<EmptyState window={{ start: 0, end: DAY }} width={660} now={DAY} message="collecting history" />)
    expect(screen.getByText('collecting history')).toBeInTheDocument()
  })
})
