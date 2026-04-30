import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'
import { openMemoryDb } from '../db/index'
import { EventStream } from '../stream'
import { ingestRoutes } from './ingest'

function makeApp() {
  const db = openMemoryDb()
  const stream = new EventStream()
  const app = new Hono()
  app.route('/ingest', ingestRoutes(db, stream))
  return { app, db, stream }
}

async function req(app: Hono, method: string, path: string, body?: unknown) {
  return app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }))
}

describe('POST /ingest/disks', () => {
  test('registers disk and returns 204', async () => {
    const { app, db } = makeApp()
    const res = await req(app, 'POST', '/ingest/disks', {
      disks: [{ device: '/dev/sdb', label: 'artemis-1', pool: 'artemis', model: 'ST4000VN008' }],
    })
    expect(res.status).toBe(204)
    const row = db.prepare(`
      SELECT d.spec_id, pm.device FROM disks d
      JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
      WHERE pm.device=?
    `).get('/dev/sdb') as { spec_id: string; device: string } | null
    expect(row).toBeTruthy()
    expect(row?.spec_id).toBe('seagate-ironwolf')
  })

  test('resolves generic spec for unknown model', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', {
      disks: [{ device: '/dev/sdb', model: 'UNKNOWN-XYZ' }],
    })
    const row = db.prepare(`
      SELECT d.spec_id FROM disks d
      JOIN pool_memberships pm ON pm.disk_id=d.id AND pm.left_at IS NULL
      WHERE pm.device=?
    `).get('/dev/sdb') as { spec_id: string } | null
    expect(row?.spec_id).toBe('generic')
  })

  test('is idempotent on repeat calls', async () => {
    const { app, db } = makeApp()
    const payload = { disks: [{ device: '/dev/sdb', pool: 'artemis' }] }
    await req(app, 'POST', '/ingest/disks', payload)
    await req(app, 'POST', '/ingest/disks', payload)
    const count = (db.prepare('SELECT COUNT(*) as n FROM disks').get() as { n: number }).n
    expect(count).toBe(1)
  })

  test('updates device path when disk moves to a new path (same pool, reboot reassignment)', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', pool: 'tank', serial: 'ABC123' }] })
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdc', pool: 'tank', serial: 'ABC123' }] })
    const count = (db.prepare('SELECT COUNT(*) as n FROM disks').get() as { n: number }).n
    expect(count).toBe(1)
    const pm = db.prepare("SELECT device FROM pool_memberships WHERE left_at IS NULL").get() as { device: string }
    expect(pm.device).toBe('/dev/sdc')
  })

  test('opens a new membership when disk moves to a different pool', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', pool: 'tank', serial: 'ABC123' }] })
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', pool: 'backup', serial: 'ABC123' }] })
    const total = (db.prepare('SELECT COUNT(*) as n FROM pool_memberships').get() as { n: number }).n
    expect(total).toBe(2)
    const active = db.prepare("SELECT pool FROM pool_memberships WHERE left_at IS NULL").get() as { pool: string }
    expect(active.pool).toBe('backup')
  })
})

describe('POST /ingest/state', () => {
  test('writes disk_states row with raw_state and resolved tier', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', model: 'ST18000NT001' }] })
    const res = await req(app, 'POST', '/ingest/state', { device: '/dev/sdb', raw_state: 'IDLE_B', ts: 1714000000 })
    expect(res.status).toBe(204)
    const row = db.prepare('SELECT raw_state, tier FROM disk_states WHERE recorded_at=1714000000').get() as { raw_state: string; tier: string } | null
    expect(row?.raw_state).toBe('IDLE_B')
    expect(row?.tier).toBe('spinning')
  })

  test('resolves IDLE_C to low_power for Exos drives', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', model: 'ST18000NT001' }] })
    await req(app, 'POST', '/ingest/state', { device: '/dev/sdb', raw_state: 'IDLE_C', ts: 1714000001 })
    const row = db.prepare('SELECT tier FROM disk_states WHERE recorded_at=1714000001').get() as { tier: string } | null
    expect(row?.tier).toBe('low_power')
  })

  test('resolves STANDBY_Z to sleep', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb' }] })
    await req(app, 'POST', '/ingest/state', { device: '/dev/sdb', raw_state: 'STANDBY_Z', ts: 1714000002 })
    const row = db.prepare('SELECT tier FROM disk_states WHERE recorded_at=1714000002').get() as { tier: string } | null
    expect(row?.tier).toBe('sleep')
  })

  test('emits SSE state event with raw_state and tier', async () => {
    const { app, stream } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb' }] })
    const events: Array<{ event: string; data: Record<string, unknown> }> = []
    stream.subscribe((event, data) => events.push({ event, data: data as Record<string, unknown> }))
    await req(app, 'POST', '/ingest/state', { device: '/dev/sdb', raw_state: 'STANDBY_Z', ts: 1714000003 })
    expect(events).toHaveLength(1)
    expect(events[0].event).toBe('state')
    expect(events[0].data.raw_state).toBe('STANDBY_Z')
    expect(events[0].data.tier).toBe('sleep')
  })
})

describe('POST /ingest/wake', () => {
  test('writes wake_events and wake_attributions rows', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', pool: 'artemis' }] })
    await req(app, 'POST', '/ingest/wake', {
      device: '/dev/sdb',
      woken_at: 1714000000,
      // php-fpm is the process inside the Nextcloud container
      attributions: [{
        process_name: 'php-fpm', confidence: 'high',
        write_count: 3, first_write_at: 1713999998, last_write_at: 1713999999,
        pool: 'tank', container_name: 'nextcloud',
      }],
    })
    const we = db.prepare('SELECT id FROM wake_events WHERE woken_at=1714000000').get() as { id: number } | null
    expect(we).toBeTruthy()
    const wa = db.prepare('SELECT process_name, container_name, confidence FROM wake_attributions WHERE wake_event_id=?').get(we!.id) as { process_name: string; container_name: string; confidence: string } | null
    expect(wa?.process_name).toBe('php-fpm')
    expect(wa?.container_name).toBe('nextcloud')
    expect(wa?.confidence).toBe('high')
  })

  test('wake without attributions inserts event only', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb' }] })
    await req(app, 'POST', '/ingest/wake', { device: '/dev/sdb', woken_at: 1714000000 })
    const weCount = (db.prepare('SELECT COUNT(*) as n FROM wake_events').get() as { n: number }).n
    const waCount = (db.prepare('SELECT COUNT(*) as n FROM wake_attributions').get() as { n: number }).n
    expect(weCount).toBe(1)
    expect(waCount).toBe(0)
  })

  test('emits SSE wake event with disk_id and primary (highest-confidence) attribution', async () => {
    const { app, stream } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', pool: 'artemis' }] })
    const events: Array<{ event: string; data: Record<string, unknown> }> = []
    stream.subscribe((event, data) => events.push({ event, data: data as Record<string, unknown> }))
    await req(app, 'POST', '/ingest/wake', {
      device: '/dev/sdb',
      woken_at: 1714000000,
      attributions: [
        { process_name: 'rsync', confidence: 'low',  write_count: 10, first_write_at: 1713999990, last_write_at: 1713999995, pool: 'artemis' },
        { process_name: 'php-fpm', confidence: 'high', write_count: 3, first_write_at: 1713999998, last_write_at: 1713999999, pool: 'artemis', container_name: 'nextcloud' },
      ],
    })
    expect(events).toHaveLength(1)
    expect(events[0].event).toBe('wake')
    expect(typeof events[0].data.disk_id).toBe('number')
    expect(events[0].data.woken_at).toBe(1714000000)
    expect(events[0].data.waker_process).toBe('php-fpm')
    expect(events[0].data.container_name).toBe('nextcloud')
    expect(events[0].data.attribution_confidence).toBe('high')
  })

  test('emits SSE wake event with null attribution fields when no attributions', async () => {
    const { app, stream } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb' }] })
    const events: Array<{ event: string; data: Record<string, unknown> }> = []
    stream.subscribe((event, data) => events.push({ event, data: data as Record<string, unknown> }))
    await req(app, 'POST', '/ingest/wake', { device: '/dev/sdb', woken_at: 1714000000 })
    expect(events[0].data.waker_process).toBeNull()
    expect(events[0].data.attribution_confidence).toBeNull()
  })
})

describe('POST /ingest/ping', () => {
  test('records last_ping in daemon_status table', async () => {
    const { app, db } = makeApp()
    const res = await req(app, 'POST', '/ingest/ping', { ts: 1714000000 })
    expect(res.status).toBe(204)
    const row = db.prepare('SELECT last_ping FROM daemon_status WHERE id=1').get() as { last_ping: number } | null
    expect(row?.last_ping).toBe(1714000000)
  })

  test('is idempotent — overwrites prior ping', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/ping', { ts: 1714000000 })
    await req(app, 'POST', '/ingest/ping', { ts: 1714000060 })
    const row = db.prepare('SELECT last_ping FROM daemon_status WHERE id=1').get() as { last_ping: number } | null
    expect(row?.last_ping).toBe(1714000060)
  })
})

describe('GET /ingest/config', () => {
  test('returns config with correct shape including ping_interval_seconds', async () => {
    const { app } = makeApp()
    const res = await req(app, 'GET', '/ingest/config')
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(typeof body.poll_interval_seconds).toBe('number')
    expect(typeof body.ping_interval_seconds).toBe('number')
    expect(typeof body.fatrace_enabled).toBe('boolean')
    expect(Array.isArray(body.watched_devices)).toBe(true)
  })
})

describe('auth middleware', () => {
  test('returns 401 when secret required and header missing', async () => {
    const db = openMemoryDb()
    const stream = new EventStream()
    const app = new Hono()
    app.route('/ingest', ingestRoutes(db, stream, 'my-secret'))
    const res = await app.fetch(new Request('http://localhost/ingest/config'))
    expect(res.status).toBe(401)
  })

  test('accepts correct bearer token', async () => {
    const db = openMemoryDb()
    const stream = new EventStream()
    const app = new Hono()
    app.route('/ingest', ingestRoutes(db, stream, 'my-secret'))
    const res = await app.fetch(new Request('http://localhost/ingest/config', {
      headers: { Authorization: 'Bearer my-secret' },
    }))
    expect(res.status).toBe(200)
  })
})
