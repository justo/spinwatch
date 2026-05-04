import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import type { EventStream } from '../stream'

export function apiRoutes(db: Database, stream: EventStream, smartctlSocket?: string) {
  const app = new Hono()

  // Active disks: those with an open pool membership (left_at IS NULL).
  app.get('/disks', c => {
    const disks = db.prepare(`
      SELECT d.id, pm.device, d.label, pm.pool, d.model, d.serial, d.spec_id,
        (SELECT raw_state   FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_raw_state,
        (SELECT tier        FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_tier,
        (SELECT recorded_at FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS last_state_change,
        (SELECT COUNT(*) FROM wake_events WHERE disk_id=d.id AND woken_at>=unixepoch('now','start of day')) AS wake_count_today,
        (SELECT COUNT(*) FROM wake_events WHERE disk_id=d.id AND woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d,
        (SELECT count    FROM load_cycles WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)             AS load_cycle_count
      FROM disks d
      JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    `).all()
    return c.json(disks)
  })

  app.get('/disks/:id', c => {
    const disk = db.prepare(`
      SELECT d.id, pm.device, d.label, pm.pool, d.model, d.serial, d.spec_id, d.created_at
      FROM disks d
      LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
      WHERE d.id=?
    `).get(c.req.param('id'))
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

  // Wake events with primary attribution (highest-confidence, most-writes per event).
  app.get('/events', c => {
    const { disk_id, from, to, limit = '50' } = c.req.query()
    let q = `
      SELECT we.id, we.disk_id, we.woken_at,
        COALESCE(pm.device, '') AS device,
        d.label,
        COALESCE(pm.pool, '') AS pool,
        wa.process_name AS waker_process,
        wa.pid          AS waker_pid,
        wa.container_id, wa.container_name,
        wa.confidence   AS attribution_confidence
      FROM wake_events we
      JOIN disks d ON d.id=we.disk_id
      LEFT JOIN pool_memberships pm ON pm.disk_id=we.disk_id AND pm.left_at IS NULL
      LEFT JOIN wake_attributions wa ON wa.id = (
        SELECT id FROM wake_attributions
        WHERE wake_event_id=we.id
        ORDER BY CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
                 write_count DESC
        LIMIT 1
      )
      WHERE 1=1`
    const params: unknown[] = []
    if (disk_id) { q += ' AND we.disk_id=?';  params.push(disk_id) }
    if (from)    { q += ' AND we.woken_at>=?'; params.push(from) }
    if (to)      { q += ' AND we.woken_at<=?'; params.push(to) }
    q += ` ORDER BY we.woken_at DESC LIMIT ${Math.min(parseInt(limit), 500)}`
    return c.json(db.prepare(q).all(...params))
  })

  app.get('/events/:id', c => {
    const event = db.prepare(`
      SELECT we.id, we.disk_id, we.woken_at,
        COALESCE(pm.device, '') AS device,
        d.label,
        COALESCE(pm.pool, '') AS pool,
        wa.process_name AS waker_process,
        wa.pid          AS waker_pid,
        wa.container_id, wa.container_name,
        wa.confidence   AS attribution_confidence
      FROM wake_events we
      JOIN disks d ON d.id=we.disk_id
      LEFT JOIN pool_memberships pm ON pm.disk_id=we.disk_id AND pm.left_at IS NULL
      LEFT JOIN wake_attributions wa ON wa.id = (
        SELECT id FROM wake_attributions
        WHERE wake_event_id=we.id
        ORDER BY CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
                 write_count DESC
        LIMIT 1
      )
      WHERE we.id=?
    `).get(c.req.param('id'))
    if (!event) return c.json({ error: 'not found' }, 404)
    return c.json(event)
  })

  app.get('/events/:id/attributions', c => {
    const rows = db.prepare(`
      SELECT id, process_name, pid, container_id, container_name, pool,
             write_count, first_write_at, last_write_at, confidence
      FROM wake_attributions
      WHERE wake_event_id = ?
      ORDER BY CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
               write_count DESC
    `).all(c.req.param('id'))
    return c.json(rows)
  })

  app.get('/stats', c => {
    const stats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
          WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='spinning')   AS drives_spinning,
        (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
          WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='low_power')  AS drives_low_power,
        (SELECT COUNT(*) FROM disks d JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
          WHERE (SELECT tier FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1)='sleep')      AS drives_sleeping,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','start of day'))  AS wakes_today,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-7 days'))       AS wakes_7d,
        (SELECT COUNT(*) FROM wake_events WHERE woken_at>=unixepoch('now','-30 days'))      AS wakes_30d
    `).get()

    // Count distinct wake events per container, not attribution rows.
    const topWaker = db.prepare(`
      SELECT wa.container_name, COUNT(DISTINCT wa.wake_event_id) AS wake_count
      FROM wake_attributions wa
      JOIN wake_events we ON we.id=wa.wake_event_id
      WHERE we.woken_at>=unixepoch('now','-7 days') AND wa.container_name IS NOT NULL
      GROUP BY wa.container_name ORDER BY wake_count DESC LIMIT 1
    `).get()
    return c.json({ ...stats, top_waker_7d: topWaker ?? null })
  })

  // Daemon liveness: reads from daemon_status (not config).
  app.get('/daemon', c => {
    const pingRow = db.prepare('SELECT last_ping FROM daemon_status WHERE id=1').get() as { last_ping: number } | null
    const pingIntervalRow = db.prepare("SELECT value FROM config WHERE key='ping_interval_seconds'").get() as { value: string } | null
    const fatraceRow = db.prepare("SELECT value FROM config WHERE key='daemon_fatrace_paths'").get() as { value: string } | null
    const lastSeenAt = pingRow?.last_ping ?? null
    const pingInterval = parseInt(pingIntervalRow?.value ?? '5')
    const now = Math.floor(Date.now() / 1000)
    const secondsAgo = lastSeenAt !== null ? now - lastSeenAt : null
    const online = secondsAgo !== null && secondsAgo < pingInterval * 3
    // fatrace_paths: undefined = daemon hasn't reported yet; null = disabled; string[] = enabled
    const fatrace_paths: string[] | null | undefined =
      fatraceRow ? JSON.parse(fatraceRow.value) : undefined
    return c.json({ online, last_seen_at: lastSeenAt, seconds_ago: secondsAgo, fatrace_paths })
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

  // Lists all known disks with their current device path and pool.
  app.get('/config/devices', c => {
    return c.json(db.prepare(`
      SELECT d.id, pm.device, d.label, pm.pool
      FROM disks d
      LEFT JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
    `).all())
  })

  // Supports label updates. Pool/device changes require a new pool membership
  // (done server-side on the next daemon /ingest/disks report).
  app.patch('/config/devices/:id', async c => {
    const body = await c.req.json<{ label?: string }>()
    if (body.label !== undefined)
      db.prepare('UPDATE disks SET label=? WHERE id=?').run(body.label, c.req.param('id'))
    return c.json({ ok: true })
  })

  app.get('/debug', c => {
    return c.json({
      disks:             db.prepare('SELECT * FROM disks ORDER BY id DESC LIMIT 200').all(),
      pool_memberships:  db.prepare('SELECT * FROM pool_memberships ORDER BY id DESC LIMIT 200').all(),
      disk_states:       db.prepare('SELECT * FROM disk_states ORDER BY recorded_at DESC LIMIT 200').all(),
      wake_events:       db.prepare('SELECT * FROM wake_events ORDER BY woken_at DESC LIMIT 100').all(),
      wake_attributions: db.prepare('SELECT * FROM wake_attributions ORDER BY id DESC LIMIT 200').all(),
      load_cycles:       db.prepare('SELECT * FROM load_cycles ORDER BY recorded_at DESC LIMIT 100').all(),
      daemon_status:     db.prepare('SELECT * FROM daemon_status').all(),
      config:            db.prepare('SELECT * FROM config ORDER BY key').all(),
    })
  })

  // Puts a drive into standby (spun down) via the smartctl-sidecar. Debug / test tool.
  // Device path is looked up from the DB — no user input reaches the shell.
  app.post('/control/sleep/:diskId', async c => {
    const pm = db.prepare(
      'SELECT device FROM pool_memberships WHERE disk_id=? AND left_at IS NULL'
    ).get(c.req.param('diskId')) as { device: string } | null
    if (!pm) return c.json({ error: 'disk not found or not active' }, 404)

    if (!smartctlSocket) return c.json({ error: 'smartctl sidecar not configured' }, 503)

    try {
      const resp = await fetch(
        `http://unix/sleep?device=${encodeURIComponent(pm.device)}`,
        // @ts-ignore — Bun-specific unix socket option
        { method: 'POST', unix: smartctlSocket }
      )
      if (!resp.ok) {
        const text = await resp.text()
        return c.json({ error: text.trim() || 'sidecar sleep failed' }, 500)
      }
      return c.json({ ok: true })
    } catch (e: any) {
      return c.json({ error: e?.message ?? 'sidecar unreachable' }, 502)
    }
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
