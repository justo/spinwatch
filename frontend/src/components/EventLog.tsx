import { useState } from 'react'
import type { WakeEvent } from '../api'

type Props = { events: WakeEvent[] }

export function EventLog({ events }: Props) {
  const [filter, setFilter] = useState('')

  const visible = filter
    ? events.filter(e =>
        e.container_name?.includes(filter) ||
        e.waker_process?.includes(filter) ||
        e.device.includes(filter)
      )
    : events

  return (
    <div>
      <input
        data-testid="event-filter"
        placeholder="Filter by process, container, or device"
        value={filter}
        onChange={e => setFilter(e.target.value)}
      />
      {visible.length === 0 ? (
        <p data-testid="empty-state">No events</p>
      ) : (
        <table>
          <tbody>
            {visible.map(e => (
              <tr key={e.id} data-testid="event-row">
                <td>{e.label ?? e.device}</td>
                <td>{e.container_name ?? e.waker_process ?? '—'}</td>
                <td>{e.attribution_confidence}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
