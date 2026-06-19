import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TimelinePanelHeader } from './TimelinePanelHeader'

describe('TimelinePanelHeader', () => {
  it('renders device, pool, stats and current status', () => {
    render(
      <TimelinePanelHeader
        dev="/dev/sda"
        pool="tank"
        model="WDC WD4003FFBX"
        size="3.6T"
        currentState="active"
        asleepPct={62}
        wakes={4}
      />,
    )
    expect(screen.getByText('/dev/sda')).toBeInTheDocument()
    expect(screen.getByText('tank')).toBeInTheDocument()
    expect(screen.getByText('62%')).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('active')).toBeInTheDocument()
  })
})
