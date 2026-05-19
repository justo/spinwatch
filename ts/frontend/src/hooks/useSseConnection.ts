import { useEffect } from 'react'
import { useStore } from '../store'
import type { Tier, WakeEvent } from '../api'

export function useSseConnection(): void {
  useEffect(() => {
    useStore.getState().setConnectionStatus('connecting')
    const es = new EventSource('/api/stream')

    const onOpen = () => {
      useStore.getState().setConnectionStatus('connected')
      useStore.getState().setConnectionError(null)
    }

    const onState = (e: MessageEvent) => {
      const d = JSON.parse(e.data) as {
        disk_id:     number
        raw_state:   string
        tier:        Tier
        recorded_at: number
      }
      useStore.getState().updateDrive({
        id:                d.disk_id,
        current_raw_state: d.raw_state,
        current_tier:      d.tier,
        last_state_change: d.recorded_at,
      })
    }

    const onWake = (e: MessageEvent) => {
      const event = JSON.parse(e.data) as WakeEvent
      const drive = useStore.getState().drives[event.disk_id]
      if (drive) {
        useStore.getState().updateDrive({
          id:               event.disk_id,
          wake_count_today: drive.wake_count_today + 1,
        })
      }
      useStore.getState().setLatestWakeEvent(event)
    }

    const onError = () => {
      if (es.readyState === EventSource.CLOSED) {
        useStore.getState().setConnectionStatus('disconnected')
        useStore.getState().setConnectionError('SSE connection closed')
      }
    }

    es.addEventListener('open', onOpen)
    es.addEventListener('state', onState)
    es.addEventListener('wake', onWake)
    es.addEventListener('error', onError)

    return () => {
      es.removeEventListener('open', onOpen)
      es.removeEventListener('state', onState)
      es.removeEventListener('wake', onWake)
      es.removeEventListener('error', onError)
      es.close()
    }
  }, [])
}
