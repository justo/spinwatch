import { Hono } from 'hono'
import type { EventStream } from '../../stream'

// Server-Sent Events: subscribes the client to the EventStream and keeps the
// connection warm with a periodic ping. Cleans up on disconnect.
export function streamRoutes(stream: EventStream) {
  const app = new Hono()

  app.get('/stream', (c) => {
    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    const enc = new TextEncoder()
    const send = (event: string, data: unknown) =>
      writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    const unsub = stream.subscribe(send)
    const ping = setInterval(() => send('ping', { ts: Math.floor(Date.now() / 1000) }), 30_000)
    c.req.raw.signal.addEventListener('abort', () => {
      unsub()
      clearInterval(ping)
      writer.close()
    })
    return new Response(readable, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    })
  })

  return app
}
