import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { EventLog } from './EventLog'
import type { WakeEvent } from '../api'

// php-fpm is the process inside the Nextcloud container. The container_name
// is resolved separately from /proc/{pid}/cgroup by the daemon.
const event = (overrides: Partial<WakeEvent> = {}): WakeEvent => ({
  id: 1, disk_id: 1, device: '/dev/sdb', label: 'tank-1', pool: 'tank',
  woken_at: 1714000000, waker_pid: 4821, waker_process: 'php-fpm',
  container_id: 'a3f9b1c2d4e5', container_name: 'nextcloud',
  attribution_confidence: 'high', ...overrides,
})

test('renders event rows', () => {
  render(<EventLog events={[event(), event({ id: 2 })]} />)
  expect(screen.getAllByTestId('event-row')).toHaveLength(2)
})

test('shows empty state when no events', () => {
  render(<EventLog events={[]} />)
  expect(screen.getByTestId('empty-state')).toBeInTheDocument()
})

test('filters by container name (nextcloud)', async () => {
  const user = userEvent.setup()
  render(<EventLog events={[
    event(),
    // Syncthing file sync (process and container name are the same)
    event({ id: 2, container_name: 'syncthing', waker_process: 'syncthing' }),
  ]} />)
  await user.type(screen.getByTestId('event-filter'), 'syncthing')
  expect(screen.getAllByTestId('event-row')).toHaveLength(1)
})

test('filters by non-containerised process name (smbd)', async () => {
  const user = userEvent.setup()
  render(<EventLog events={[
    event(),
    // smbd is the Samba daemon — not in any container, woken the drive via SMB access
    event({ id: 2, container_name: null, container_id: null, waker_process: 'smbd', waker_pid: 7742 }),
  ]} />)
  await user.type(screen.getByTestId('event-filter'), 'smbd')
  expect(screen.getAllByTestId('event-row')).toHaveLength(1)
})

test('shows empty state after filter yields no results', async () => {
  const user = userEvent.setup()
  render(<EventLog events={[event()]} />)
  await user.type(screen.getByTestId('event-filter'), 'zzznomatch')
  expect(screen.getByTestId('empty-state')).toBeInTheDocument()
})
