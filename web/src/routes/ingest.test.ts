import { describe, test, expect, beforeEach } from 'bun:test'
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
  test('upserts disks and returns 204', async () => {
    const { app, db } = makeApp()
    const res = await req(app, 'POST', '/ingest/disks', {
      disks: [{ device: '/dev/sdb', label: 'artemis-1', pool: 'artemis', model: 'ST4000VN008' }],
    })
    expect(res.status).toBe(204)
    const row = db.prepare('SELECT device, spec_id FROM disks WHERE device=?').get('/dev/sdb') as { device: string; spec_id: string } | null
    expect(row).toBeTruthy()
    expect(row?.spec_id).toBe('seagate-ironwolf')
  })

  test('resolves generic spec for unknown model', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', {
      disks: [{ device: '/dev/sdb', model: 'UNKNOWN-XYZ' }],
    })
    const row = db.prepare('SELECT spec_id FROM disks WHERE device=?').get('/dev/sdb') as { spec_id: string } | null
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
})

describe('POST /ingest/state', () => {
  test('writes disk_states row with raw_state and resolved tier', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb', model: 'ST18000NT001' }] })
    const res = await req(app, 'POST', '/ingest/state', { device: '/dev/sdb', raw_state: 'IDLE_B', ts: 1714000000 })
    expect(res.status).toBe(204)
    const row = db.prepare('SELECT raw_state, tier FROM disk_states WHERE recorded_at=1714000000').get() as { raw_state: string; tier: string } | null
    expect(row?.raw_state).toBe('IDLE_B')
    expect(row?.tier).toBe('spinning')   // Exos: IDLE_B → spinning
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
  test('writes wake_events row', async () => {
    const { app, db } = makeApp()
    await req(app, 'POST', '/ingest/disks', { disks: [{ device: '/dev/sdb' }] })
    await req(app, 'POST', '/ingest/wake', {
      device: '/dev/sdb', woken_at: 1714000000,
      waker_process: 'plex', attribution_confidence: 'high',
    })
    const row = db.prepare('SELECT waker_process FROM wake_events').get() as { waker_process: string } | null
    expect(row?.waker_process).toBe('plex')
  })
})

describe('GET /ingest/config', () => {
  test('returns config with correct shape', async () => {
    const { app } = makeApp()
    const res = await req(app, 'GET', '/ingest/config')
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(typeof body.poll_interval_seconds).toBe('number')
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
