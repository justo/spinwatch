import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import type { EventStream } from '../stream'
import {
  registerDisk,
  insertState,
  insertWake,
  insertLoadCycle,
  getConfig,
  getWatchedDevices,
  type WakeAttribution
} from '../db'
import { matchSpec, resolveTier } from '../specs'

export function ingestRoutes(db: Database, stream: EventStream, secret?: string) {
  const app = new Hono()

  app.use('*', async (c, next) => {
    if (secret) {
      if (c.req.header('Authorization') !== `Bearer ${secret}`) {
        return c.json({ error: 'unauthorized' }, 401)
      }
    }
    await next()
  })

  app.post('/disks', async c => {
    const { disks } = await c.req.json<{
      disks: Array<{ device: string; label?: string; pool?: string; model?: string; serial?: string }>
    }>()
    for (const d of disks) {
      const spec = matchSpec(d.model)
      registerDisk(db, { ...d, spec_id: spec.id })
    }
    return c.body(null, 204)
  })

  app.post('/state', async c => {
    const body = await c.req.json<{ device: string; raw_state: string; ts: number }>()
    const diskRow = db.prepare(`
      SELECT d.model FROM disks d
      JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
      WHERE pm.device = ?
    `).get(body.device) as { model: string | null } | null
    const spec = matchSpec(diskRow?.model)
    const tier = resolveTier(body.raw_state, spec)
    const diskId = insertState(db, body.device, body.raw_state, tier, body.ts)
    stream.emit('state', {
      disk_id: diskId,
      device: body.device,
      raw_state: body.raw_state,
      tier,
      recorded_at: body.ts,
    })
    return c.body(null, 204)
  })

  app.post('/wake', async c => {
    const body = await c.req.json<{
      device: string
      woken_at?: number
      attributions?: WakeAttribution[]
    }>()
    const { diskId, wokenAt } = insertWake(db, body)

    // Pick primary attribution (highest confidence, then most writes) to inline on the SSE event.
    const confOrder: Record<string, number> = { high: 0, medium: 1, low: 2, unknown: 3 }
    const primary = body.attributions
      ?.slice()
      .sort((a, b) => (confOrder[a.confidence] ?? 3) - (confOrder[b.confidence] ?? 3) || b.write_count - a.write_count)[0]
      ?? null

    stream.emit('wake', {
      disk_id:                diskId,
      device:                 body.device,
      woken_at:               wokenAt,
      waker_process:          primary?.process_name   ?? null,
      waker_pid:              primary?.pid            ?? null,
      container_id:           primary?.container_id   ?? null,
      container_name:         primary?.container_name ?? null,
      attribution_confidence: primary?.confidence     ?? null,
    })
    return c.body(null, 204)
  })

  app.post('/load-cycle', async c => {
    const body = await c.req.json<{ device: string; count: number; ts: number }>()
    insertLoadCycle(db, body.device, body.count, body.ts)
    return c.body(null, 204)
  })

  // Records a daemon heartbeat in the dedicated daemon_status table (not config).
  // fatrace_paths is piggybacked here: null=disabled, []=enabled/no pools, ["/x"]=ready.
  app.post('/ping', async c => {
    const body = await c.req.json<{ ts?: number; fatrace_paths?: string[] | null }>()
    const ts = body.ts ?? Math.floor(Date.now() / 1000)
    db.prepare(
      'INSERT INTO daemon_status (id, last_ping) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ping=excluded.last_ping'
    ).run(ts)
    if ('fatrace_paths' in body) {
      db.prepare(
        "INSERT INTO config (key,value,updated_at) VALUES ('daemon_fatrace_paths',?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
      ).run(JSON.stringify(body.fatrace_paths ?? null))
    }
    return c.body(null, 204)
  })

  app.get('/config', c => {
    const config = getConfig(db)
    const watched_devices = getWatchedDevices(db)
    return c.json({
      poll_interval_seconds:      parseInt(config.poll_interval_seconds      ?? '30'),
      ping_interval_seconds:      parseInt(config.ping_interval_seconds      ?? '5'),
      fatrace_enabled:            config.fatrace_enabled === 'true',
      retention_days:             parseInt(config.retention_days             ?? '90'),
      attribution_window_seconds: parseInt(config.attribution_window_seconds ?? '5'),
      watched_devices,
    })
  })

  return app
}
