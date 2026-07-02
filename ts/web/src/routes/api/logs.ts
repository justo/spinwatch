import { Hono } from 'hono'
import { readLogEntries, logFilesOldestFirst } from '../../probe-logs'

export function logsRoutes() {
  const app = new Hono()

  // Probe log files — read newest-first with cursor-based pagination.
  // Response: { entries: LogEntry[], has_more: boolean }
  // Query params: limit (default 100, max 5000), before (Unix ms, exclusive),
  // level (filter), search (substring over msg + attr values). level/search are
  // applied across the full rotated history, so rare levels and old matches are
  // reachable without the client loading everything.
  app.get('/probe/logs', async (c) => {
    const logDir = process.env.LOG_DIR ?? ''
    if (!logDir) return c.json({ entries: [], has_more: false })

    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 5000)
    const beforeRaw = c.req.query('before')
    const before = beforeRaw ? parseInt(beforeRaw, 10) : null
    const level = c.req.query('level')?.toLowerCase() || null
    const search = c.req.query('search') || null

    return c.json(await readLogEntries(logDir, { limit, before, level, search }))
  })

  // Raw log download — concatenates every probe log file (rotated backups oldest
  // first, then the current file) and streams them verbatim as a text attachment.
  app.get('/probe/logs/download', (c) => {
    const logDir = process.env.LOG_DIR ?? ''
    if (!logDir) return c.text('no log directory configured\n', 404)

    const ordered = logFilesOldestFirst(logDir)
    if (ordered.length === 0) return c.text('no log files found\n', 404)

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const f of ordered) {
            const reader = Bun.file(f).stream().getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
          }
          controller.close()
        } catch (e) {
          controller.error(e)
        }
      },
    })

    return new Response(body, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="probe-${stamp}.log"`,
      },
    })
  })

  return app
}
