import { useEffect, useState } from 'react'
import { api } from './api'
import type { Disk, WakeEvent, Tier } from './api'
import { DriveCard } from './components/DriveCard'
import { EventLog } from './components/EventLog'
import { useEventStream } from './hooks/useEventStream'

export default function App() {
  const [disks, setDisks] = useState<Disk[]>([])
  const [events, setEvents] = useState<WakeEvent[]>([])

  useEffect(() => {
    api.getDisks().then(setDisks)
    api.getEvents({ limit: 50 }).then(setEvents)
  }, [])

  useEventStream({
    state: (data) => {
      const d = data as { disk_id: number; raw_state: string; tier: Tier; recorded_at: number }
      setDisks(prev => prev.map(disk =>
        disk.id === d.disk_id
          ? { ...disk, current_raw_state: d.raw_state, current_tier: d.tier, last_state_change: d.recorded_at }
          : disk
      ))
    },
    wake: (data) => {
      setEvents(prev => [data as WakeEvent, ...prev.slice(0, 49)])
    },
  })

  return (
    <main>
      <h1>SpinWatch</h1>
      <section>
        {disks.map(disk => <DriveCard key={disk.id} disk={disk} />)}
      </section>
      <section>
        <EventLog events={events} />
      </section>
    </main>
  )
}
