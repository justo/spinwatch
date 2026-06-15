import { Hono } from 'hono'
import path from 'path'
import { existsSync, readFileSync } from 'fs'
import os from 'os'
import type { Database } from 'bun:sqlite'
import type { EventStream } from '../stream'
import type { ProbeClient } from '../poller/probe-client'
import { queryDiskStates, getSessions, queryIoSessions } from '../db'

export function apiRoutes(db: Database, stream: EventStream, probe?: ProbeClient | null) {
  const app = new Hono()

  app.get('/system', c => {
    let hostname: string | null = null
    try { hostname = readFileSync('/host/etc/hostname', 'utf-8').trim() } catch { /* fallback */ }
    if (!hostname) hostname = os.hostname()

    let os_version: string | null = null
    try {
      const fields: Record<string, string> = {}
      for (const line of readFileSync('/host/etc/os-release', 'utf-8').split('\n')) {
        const m = line.match(/^([A-Z_]+)="?([^"\n]*)"?$/)
        if (m && m[1]) fields[m[1]] = m[2] ?? ''
      }
      os_version = fields.PRETTY_NAME ?? null
    } catch { /* not available */ }

    return c.json({
      hostname,
      os_version,
      app_version: process.env.SPINWATCH_VERSION ?? '0.0.1',
      app_commit:  process.env.SPINWATCH_COMMIT  ?? 'dev',
    })
  })

  // Active disks: those with an open pool membership (left_at IS NULL).
  app.get('/disks', c => {
    const disks = db.prepare(`
      SELECT d.id, pm.device, d.label, pm.pool, d.model, d.serial, d.spec_id,
        (SELECT raw_state   FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_raw_state,
        (SELECT tier        FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS current_tier,
        (SELECT recorded_at FROM disk_states WHERE disk_id=d.id ORDER BY recorded_at DESC LIMIT 1) AS last_state_change,
        (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
          WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','start of day')) AS wake_count_today,
        (SELECT COUNT(*) FROM wake_event_disks wed JOIN wake_events we ON we.id=wed.wake_event_id
          WHERE wed.disk_id=d.id AND we.woken_at>=unixepoch('now','-7 days'))     AS wake_count_7d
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

  // State history, newest-first. When `from` is given, the response also carries
  // the most recent transition *before* the window as an anchor, so a window
  // with no transitions (an always-spinning drive) still renders. See #61.
  app.get('/disks/:id/states', c => {
    const { from, to, limit } = c.req.query()
    const num = (v: string | undefined) => (v === undefined ? undefined : parseInt(v, 10))
    const rows = queryDiskStates(db, parseInt(c.req.param('id'), 10), {
      from:  num(from),
      to:    num(to),
      limit: num(limit) ?? 200,
    })
    return c.json(rows)
  })

  // Daemon coverage: sessions overlapping [from, to]. Anything outside a session
  // is real downtime and the timeline renders it as a gap rather than extending
  // the last known state across it. Defaults to the last 24h.
  app.get('/coverage', c => {
    const now = Math.floor(Date.now() / 1000)
    const from = parseInt(c.req.query('from') ?? String(now - 24 * 3600), 10)
    const to   = parseInt(c.req.query('to')   ?? String(now), 10)
    return c.json(getSessions(db, from, to))
  })

  // Pool membership intervals overlapping [from, to]. The timeline uses these to
  // attribute each disk's state segments to the pool it was actually in at that
  // time, so history doesn't retroactively move when a disk changes pools. #61
  app.get('/memberships', c => {
    const now = Math.floor(Date.now() / 1000)
    const from = parseInt(c.req.query('from') ?? String(now - 24 * 3600), 10)
    const to   = parseInt(c.req.query('to')   ?? String(now), 10)
    const rows = db.prepare(`
      SELECT id, disk_id, pool, device, joined_at, left_at
      FROM pool_memberships
      WHERE joined_at <= ? AND (left_at IS NULL OR left_at >= ?)
      ORDER BY disk_id ASC, joined_at ASC
    `).all(to, from)
    return c.json(rows)
  })

  // Continuous IO attribution sessions (#84): ranged intervals of activity by
  // one identity (process + container + pool), overlapping [from, to], optionally
  // scoped to one pool. These render as bars on the timeline's process-activity
  // track. Defaults to the last 24h. Empty unless the feature is enabled.
  app.get('/activity', c => {
    const now = Math.floor(Date.now() / 1000)
    const from = parseInt(c.req.query('from') ?? String(now - 24 * 3600), 10)
    const to   = parseInt(c.req.query('to')   ?? String(now), 10)
    const pool = c.req.query('pool') ?? null
    return c.json(queryIoSessions(db, { pool, from, to }))
  })

  // Wake events with primary attribution (highest-confidence, earliest-event per
  // wake) and the set of member drives that woke together for this pool wake
  // (#23). The members are aggregated into a JSON array so each wake is one row.
  const WAKE_SELECT = `
    SELECT we.id, we.woken_at, we.pool,
      (SELECT json_group_array(json_object(
          'disk_id', wed.disk_id,
          'device',  COALESCE(pm.device, ''),
          'label',   d.label))
       FROM wake_event_disks wed
       JOIN disks d ON d.id = wed.disk_id
       LEFT JOIN pool_memberships pm ON pm.disk_id = wed.disk_id AND pm.left_at IS NULL
       WHERE wed.wake_event_id = we.id) AS disks_json,
      wa.process_name AS waker_process,
      wa.pid          AS waker_pid,
      wa.container_id, wa.container_name,
      wa.source       AS attribution_source,
      wa.confidence   AS attribution_confidence
    FROM wake_events we
    LEFT JOIN wake_attributions wa ON wa.id = (
      SELECT id FROM wake_attributions
      WHERE wake_event_id=we.id
      ORDER BY is_primary DESC,
               CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
               first_event_at ASC
      LIMIT 1
    )`

  // Parse the aggregated member array into a real `disks` field on the response.
  const mapEvent = (r: Record<string, unknown>) => {
    const { disks_json, ...rest } = r
    return { ...rest, disks: disks_json ? JSON.parse(disks_json as string) : [] }
  }

  app.get('/events', c => {
    const { disk_id, from, to, limit = '50' } = c.req.query()
    let q = WAKE_SELECT + ' WHERE 1=1'
    const params: string[] = []
    // Filter to wakes this disk was a member of (it may be one of several).
    if (disk_id) { q += ' AND we.id IN (SELECT wake_event_id FROM wake_event_disks WHERE disk_id=?)'; params.push(disk_id) }
    if (from)    { q += ' AND we.woken_at>=?'; params.push(from) }
    if (to)      { q += ' AND we.woken_at<=?'; params.push(to) }
    q += ` ORDER BY we.woken_at DESC LIMIT ${Math.min(parseInt(limit), 500)}`
    return c.json((db.prepare(q).all(...params) as Record<string, unknown>[]).map(mapEvent))
  })

  app.get('/events/:id', c => {
    const event = db.prepare(WAKE_SELECT + ' WHERE we.id=?').get(c.req.param('id')) as Record<string, unknown> | null
    if (!event) return c.json({ error: 'not found' }, 404)
    return c.json(mapEvent(event))
  })

  app.get('/events/:id/attributions', c => {
    const rows = db.prepare(`
      SELECT id, process_name, pid, container_id, container_name, pool, source,
             read_count, write_count, first_event_at, last_event_at, confidence,
             raw_process_name, enrichment_source, dataset, score, is_primary
      FROM wake_attributions
      WHERE wake_event_id = ?
      ORDER BY is_primary DESC,
               CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END,
               read_count + write_count DESC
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
    `).get() as Record<string, number>

    // Count distinct wake events per container, not attribution rows.
    const topWaker = db.prepare(`
      SELECT wa.container_name, COUNT(DISTINCT wa.wake_event_id) AS wake_count
      FROM wake_attributions wa
      JOIN wake_events we ON we.id=wa.wake_event_id
      WHERE we.woken_at>=unixepoch('now','-7 days') AND wa.container_name IS NOT NULL
      GROUP BY wa.container_name ORDER BY wake_count DESC LIMIT 1
    `).get() as { container_name: string; wake_count: number } | null
    return c.json({ ...stats, top_waker_7d: topWaker })
  })

  // Top wake causes over a range: the primary attribution per wake, grouped by
  // (process, source). `wakes` counts wakes caused; `peak` is the busiest single
  // hour for that cause. Drives the dashboard's Wake Causes card.
  const CAUSE_RANGES: Record<string, number> = {
    '24h': 86400, '1w': 604800, '1mo': 2592000, '3mo': 7776000,
  }
  app.get('/stats/causes', c => {
    const range = c.req.query('range') ?? '24h'
    const seconds = CAUSE_RANGES[range] ?? CAUSE_RANGES['24h']!
    const since = Math.floor(Date.now() / 1000) - seconds
    const rows = db.prepare(`
      WITH primary_wakes AS (
        SELECT wa.process_name AS process, wa.source AS source, we.woken_at AS woken_at
        FROM wake_attributions wa
        JOIN wake_events we ON we.id = wa.wake_event_id
        WHERE wa.is_primary = 1 AND we.woken_at >= ?
      ),
      hourly AS (
        SELECT process, source, woken_at / 3600 AS hr, COUNT(*) AS cnt
        FROM primary_wakes GROUP BY process, source, hr
      )
      SELECT p.process, p.source, COUNT(*) AS wakes,
             (SELECT MAX(cnt) FROM hourly h WHERE h.process = p.process AND h.source = p.source) AS peak
      FROM primary_wakes p
      GROUP BY p.process, p.source
      ORDER BY wakes DESC
      LIMIT 12
    `).all(since)
    return c.json(rows)
  })

  // Poll-loop liveness: reads from daemon_status (table name kept for migration
  // compatibility; the row is now stamped by web's in-process heartbeat ticker).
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
  // (done server-side on the next poll-loop registerDisk call).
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
      wake_event_disks:  db.prepare('SELECT * FROM wake_event_disks ORDER BY wake_event_id DESC LIMIT 200').all(),
      wake_attributions: db.prepare('SELECT * FROM wake_attributions ORDER BY id DESC LIMIT 200').all(),
      daemon_status:     db.prepare('SELECT * FROM daemon_status').all(),
      config:            db.prepare('SELECT * FROM config ORDER BY key').all(),
    })
  })

  // Puts a drive into standby (spun down) via the probe. Debug / test tool.
  // Device path is looked up from the DB — no user input reaches the shell.
  app.post('/control/sleep/:diskId', async c => {
    const pm = db.prepare(
      'SELECT device FROM pool_memberships WHERE disk_id=? AND left_at IS NULL'
    ).get(c.req.param('diskId')) as { device: string } | null
    if (!pm) return c.json({ error: 'disk not found or not active' }, 404)

    if (!probe) return c.json({ error: 'probe not configured' }, 503)

    try {
      await probe.sleep(pm.device)
      return c.json({ ok: true })
    } catch (e: any) {
      const msg: string = e?.message ?? 'probe unreachable'
      // ProbeClient throws "probe /sleep: status NNN — <body>" for non-OK probe responses.
      const statusMatch = msg.match(/status \d{3}(?: — (.+))?$/)
      if (statusMatch) return c.json({ error: statusMatch[1] || 'probe sleep failed' }, 500)
      return c.json({ error: msg }, 502)
    }
  })

  // Probe log files — read newest-first with cursor-based pagination.
  // Response: { entries: LogEntry[], has_more: boolean }
  // Query params: limit (default 100, max 500), before (Unix ms, exclusive), level (filter)
  app.get('/probe/logs', async c => {
    const logDir = process.env.LOG_DIR ?? ''
    if (!logDir) return c.json({ entries: [], has_more: false })

    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 500)
    const beforeRaw = c.req.query('before')
    const before = beforeRaw ? parseInt(beforeRaw, 10) : null
    const levelFilter = c.req.query('level')?.toLowerCase() || null

    const base  = path.join(logDir, 'probe.log')
    const candidates = [base, base + '.1', base + '.2', base + '.3']
    const files = candidates.filter(f => existsSync(f))

    const BASE_KEYS = new Set(['time', 'level', 'msg'])
    type LogEntry = { time: number; level: string; msg: string; attrs?: Record<string, unknown> }

    function parseLine(line: string): LogEntry | null {
      try {
        const e = JSON.parse(line) as Record<string, unknown>
        const timeMs = new Date(e.time as string).getTime()
        if (!isFinite(timeMs)) return null
        const attrs = Object.fromEntries(Object.entries(e).filter(([k]) => !BASE_KEYS.has(k)))
        return {
          time:  timeMs,
          level: ((e.level as string) ?? 'INFO').toUpperCase(),
          msg:   (e.msg as string) ?? '',
          ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
        }
      } catch { return null }
    }

    const results: LogEntry[] = []
    let done = false

    for (const file of files) {
      if (done) break
      const text = await Bun.file(file).text().catch(() => '')
      const lines = text.split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim()
        if (!line) continue
        const entry = parseLine(line)
        if (!entry) continue
        if (before !== null && entry.time >= before) continue
        if (levelFilter && entry.level.toLowerCase() !== levelFilter) continue
        results.push(entry)
        if (results.length > limit) { done = true; break }
      }
    }

    return c.json({ entries: results.slice(0, limit), has_more: results.length > limit })
  })

  // Raw log download — concatenates every probe log file (rotated backups oldest
  // first, then the current file) and streams them verbatim as a text attachment.
  app.get('/probe/logs/download', c => {
    const logDir = process.env.LOG_DIR ?? ''
    if (!logDir) return c.text('no log directory configured\n', 404)

    const base = path.join(logDir, 'probe.log')
    const ordered = [base + '.3', base + '.2', base + '.1', base].filter(f => existsSync(f))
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
