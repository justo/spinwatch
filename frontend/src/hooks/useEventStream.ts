import { useEffect, useRef } from 'react'

type StreamEvent = 'state' | 'wake' | 'ping'
type Handler = (data: unknown) => void

export function useEventStream(handlers: Partial<Record<StreamEvent, Handler>>) {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    const es = new EventSource('/api/stream')

    const onState = (e: MessageEvent) => handlersRef.current.state?.(JSON.parse(e.data))
    const onWake  = (e: MessageEvent) => handlersRef.current.wake?.(JSON.parse(e.data))
    const onPing  = (e: MessageEvent) => handlersRef.current.ping?.(JSON.parse(e.data))

    es.addEventListener('state', onState)
    es.addEventListener('wake',  onWake)
    es.addEventListener('ping',  onPing)

    return () => {
      es.removeEventListener('state', onState)
      es.removeEventListener('wake',  onWake)
      es.removeEventListener('ping',  onPing)
      es.close()
    }
  }, [])
}
