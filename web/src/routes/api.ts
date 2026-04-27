import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import type { EventStream } from '../stream'

export function apiRoutes(db: Database, stream: EventStream) {
  const app = new Hono()

  app.get('/disks', c => {
    const disks = db.prepare(`
      SELECT d.id, d.device, d.label, d.pool, d.model, d.serial, d.spec_id,
        (SELECT raw_state FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_raw_state,
        (SELECT tier      FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_tier,
        (SELECT recorded_at FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS last_state_change,
        (SELECT COUNT(*) FROM wake_events WHERE disk_id=d.id AND woken_at>=unixepoch('now','start of day')) AS wake_count_today,
        (SELECT COUNT(*) FROM wake_events WHERE disk_id=d.id AND woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d,
        (SELECT count    FROM load_cycles WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)             AS load_cycle_count
      FROM disks d WHERE d.watched=1
    `).all()
    return c.json(disks)
  })

  app.get('/disks/:id', c => {
    const disk = db.prepare('SELECT * FROM disks WHERE id=?').get(c.req.param('id'))
    if (!disk) return c.json({ error: 'not found' }, 404)
    return c.json(disk)
  })

  app.get('/disks/:id/states', c => {
    const { from, to, limit = '200' } = c.req.query()
    let q = 'SELECT * FROM disk_states WHERE disk_id=?'
    const params: unknown[] = [c.req.param('id')]
    if (from) { q += ' AND recorded_at>=?'; params.push(from) }
    if (to)   { q += ' AND recorded_at<=?'; params.push(to) }
    q += ` ORDER BY recorded_at DESC LIMIT ${Math.min(parseInt(limit), 1000)}`
    return c.json(db.prepare(q).all(...params))
  })

  app.get('/events', c => {
    const { disk_id, from, to, limit = '50' } = c.req.query()
    let q = 'SELECT we.*, d.device, d.label, d.pool FROM wake_events we JOIN disks d ON d.id=we.disk_id WHERE 1=1'
    const params: unknown[] = []
    if (disk_id) { q += ' AND we.disk_id=?';  params.push(disk_id) }
    if (from)    { q += ' AND we.woken_at>=?'; params.push(from) }
    if (to)      { q += ' AND we.woken_at<=?'; params.push(to) }
    q += ` ORDER BY we.woken_at DESC LIMIT ${Math.min(parseInt(limit), 500)}`
    return c.json(db.prepare(q).all(...params))
  })

  app.get('/events/:id', c => {
    const event = db.prepare(
      'SELECT we.*, d.device, d.label, d.pool FROM wake_events we JOIN disks d ON d.id=we.disk_id WHERE we.id=?'
    ).get(c.req.param('id'))
    if (!event) return c.json({ error: 'not found' }, 404)
    return c.json(event)
  })

  app.get('/stats', c => {
    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM disks d WHERE watched=1 AND
          (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='spinning')   AS drives_spinning,
        (SELECT COUNT(*) FROM disks d WHERE watched=1 AND
          (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='low_power')  AS drives_low_power,
        (SELECT COUNT(*) FROM disks d WHERE watched=1 AND
          (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='sleep')      AS drives_sleeping,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','start of day'))  AS wakes_today,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-7 days'))       AS wakes_7d,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-30 days'))      AS wakes_30d
    `).get()
    const topWaker = db.prepare(`
      SELECT container_name, COUNT(*) AS wake_count FROM wake_events
      WHERE woken_at>=unixepoch('now','-7 days') AND container_name IS NOT NULL
      GROUP BY container_name ORDER BY wake_count DESC LIMIT 1
    `).get()
    return c.json({ ...stats, top_waker_7d: topWaker ?? null })
  })

  app.get('/config', c => {
    const rows = db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[]
    return c.json(Object.fromEntries(rows.map(r => [r.key, r.value])))
  })

  app.patch('/config', async c => {
    const body = await c.req.json<Record<string, string>>()
    const stmt = db.prepare(
      'INSERT INTO config (key,value,updated_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at'
    )
    for (const [k, v] of Object.entries(body)) stmt.run(k, v)
    return c.json({ ok: true })
  })

  app.get('/config/devices', c => {
    return c.json(db.prepare('SELECT id, device, label, pool, watched FROM disks').all())
  })

  app.patch('/config/devices/:id', async c => {
    const body = await c.req.json<{ watched?: boolean; label?: string }>()
    if (body.watched !== undefined)
      db.prepare('UPDATE disks SET watched=? WHERE id=?').run(body.watched ? 1 : 0, c.req.param('id'))
    if (body.label !== undefined)
      db.prepare('UPDATE disks SET label=? WHERE id=?').run(body.label, c.req.param('id'))
    return c.json({ ok: true })
  })

  app.get('/stream', c => {
    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    const enc = new TextEncoder()
    const send = (event: string, data: unknown) =>
      writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    const unsub = stream.subscribe(send)
    const ping = setInterval(() => send('ping', { ts: Math.floor(Date.now() / 1000) }), 30_000)
    c.req.raw.signal.addEventListener('abort', () => { unsub(); clearInterval(ping); writer.close() })
    return new Response(readable, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    })
  })

  return app
}
