import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { EventLog } from './EventLog'
import type { WakeEvent } from '../api'

const event = (overrides: Partial<WakeEvent> = {}): WakeEvent => ({
  id: 1, disk_id: 1, device: '/dev/sdb', label: 'artemis-1', pool: 'artemis',
  woken_at: 1714000000, waker_pid: 42, waker_process: 'plex',
  waker_path: '/mnt/tank/media/file.mkv', container_id: 'abc123',
  container_name: 'plex', attribution_confidence: 'high', ...overrides,
})

test('renders event rows', () => {
  render(<EventLog events={[event(), event({ id: 2 })]} />)
  expect(screen.getAllByTestId('event-row')).toHaveLength(2)
})

test('shows empty state when no events', () => {
  render(<EventLog events={[]} />)
  expect(screen.getByTestId('empty-state')).toBeInTheDocument()
})

test('filters by container name', async () => {
  const user = userEvent.setup()
  render(<EventLog events={[event(), event({ id: 2, container_name: 'transmission', waker_process: 'transmission' })]} />)
  await user.type(screen.getByTestId('event-filter'), 'transmission')
  expect(screen.getAllByTestId('event-row')).toHaveLength(1)
})

test('shows empty state after filter yields no results', async () => {
  const user = userEvent.setup()
  render(<EventLog events={[event()]} />)
  await user.type(screen.getByTestId('event-filter'), 'zzznomatch')
  expect(screen.getByTestId('empty-state')).toBeInTheDocument()
})
