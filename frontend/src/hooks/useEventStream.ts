import { useEffect, useRef } from 'react'

type Handler = (data: unknown) => void

// Subscribes to the web server's SSE feed (/api/stream).
// Only the `state` channel is consumed today. The server also emits `wake`
// and `ping` events; both are harmlessly ignored by EventSource if no
// listener is attached.
export function useEventStream(handlers: { state?: Handler }) {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    const es = new EventSource('/api/stream')
    const onState = (e: MessageEvent) => handlersRef.current.state?.(JSON.parse(e.data))
    es.addEventListener('state', onState)
    return () => {
      es.removeEventListener('state', onState)
      es.close()
    }
  }, [])
}
