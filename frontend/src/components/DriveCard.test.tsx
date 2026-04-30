import { render, screen } from '@testing-library/react'
import { vi, beforeEach } from 'vitest'
import { DriveCard } from './DriveCard'
import type { Disk } from '../api'

// DriveCard fetches state history on mount; return empty list in tests
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }))
})

const base: Disk = {
  id: 1, device: '/dev/sdb', label: 'artemis-1', pool: 'artemis',
  model: 'ST18000NT001', serial: 'WFN0XXXX', spec_id: 'seagate-exos',
  current_raw_state: 'STANDBY_Z', current_tier: 'sleep',
  last_state_change: Math.floor(Date.now() / 1000) - 120,
  wake_count_today: 3, wake_count_7d: 14, load_cycle_count: 12456,
}

test('shows "Asleep" badge for sleep tier', () => {
  render(<DriveCard disk={base} />)
  expect(screen.getByTestId('tier-badge')).toHaveTextContent('Asleep')
})

test('shows "Spinning" badge for spinning tier', () => {
  render(<DriveCard disk={{ ...base, current_tier: 'spinning', current_raw_state: 'IDLE_B' }} />)
  expect(screen.getByTestId('tier-badge')).toHaveTextContent('Spinning')
})

test('shows "Low Power" badge for low_power tier', () => {
  render(<DriveCard disk={{ ...base, current_tier: 'low_power', current_raw_state: 'IDLE_C' }} />)
  expect(screen.getByTestId('tier-badge')).toHaveTextContent('Low Power')
})

test('shows raw state detail', () => {
  render(<DriveCard disk={base} />)
  expect(screen.getByTestId('raw-state')).toHaveTextContent('STANDBY_Z')
})

test('shows IDLE_B as raw state when spinning', () => {
  render(<DriveCard disk={{ ...base, current_tier: 'spinning', current_raw_state: 'IDLE_B' }} />)
  expect(screen.getByTestId('raw-state')).toHaveTextContent('IDLE_B')
})

test('displays wake count today', () => {
  render(<DriveCard disk={base} />)
  expect(screen.getByTestId('wake-count')).toHaveTextContent('3 wakes today')
})

test('formats time in state as minutes', () => {
  render(<DriveCard disk={base} />)
  expect(screen.getByTestId('time-in-state')).toHaveTextContent('2m')
})

test('uses device as fallback when label is null', () => {
  render(<DriveCard disk={{ ...base, label: null }} />)
  expect(screen.getByText('/dev/sdb')).toBeInTheDocument()
})

test('falls back to sleep tier when current_tier is null', () => {
  render(<DriveCard disk={{ ...base, current_tier: null, current_raw_state: null }} />)
  expect(screen.getByTestId('tier-badge')).toHaveTextContent('Asleep')
})
