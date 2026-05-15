import { describe, test, expect, afterEach } from 'bun:test'
import { Hono } from 'hono'
import { openMemoryDb, registerDisk, insertState, insertWake } from '../db/index'
import { EventStream } from '../stream'
import { ProbeClient } from '../poller/probe-client'
import { apiRoutes } from './api'

function makeApp(probeSocket?: string) {
  const db = openMemoryDb()
  const stream = new EventStream()
  const probe = probeSocket ? new ProbeClient({ socket: probeSocket }) : undefined
  const app = new Hono()
  app.route('/api', apiRoutes(db, stream, probe))
  return { app, db, stream }
}

function seed(db: ReturnType<typeof openMemoryDb>) {
  const now = Math.floor(Date.now() / 1000)
  registerDisk(db, { device: '/dev/sdb', label: 'tank-1', pool: 'tank', spec_id: 'seagate-exos' })
  registerDisk(db, { device: '/dev/sdc', label: 'tank-2', pool: 'tank', spec_id: 'seagate-exos' })
  insertState(db, '/dev/sdb', 'STANDBY_Z', 'sleep',   now - 60)
  insertState(db, '/dev/sdc', 'IDLE_B',    'spinning', now - 30)
  // Nextcloud file upload (php-fpm process inside the nextcloud container) woke /dev/sdb
  insertWake(db, {
    device: '/dev/sdb', woken_at: now - 60,
    attributions: [{
      process_name: 'php-fpm', container_name: 'nextcloud',
      write_count: 2, first_write_at: now - 62, last_write_at: now - 61,
      confidence: 'high', pool: 'tank',
    }],
  })
}

async function get(app: Hono, path: string) {
  return app.fetch(new Request(`http://localhost${path}`))
}

describe('GET /api/disks', () => {
  test('returns all active disks (those with open memberships)', async () => {
    const { app, db } = makeApp()
    seed(db)
    const disks = await (await get(app, '/api/disks')).json() as unknown[]
    expect(disks).toHaveLength(2)
  })

  test('includes current_raw_state and current_tier', async () => {
    const { app, db } = makeApp()
    seed(db)
    const disks = await (await get(app, '/api/disks')).json() as Array<{
      device: string; current_raw_state: string; current_tier: string
    }>
    const sdb = disks.find(d => d.device === '/dev/sdb')
    expect(sdb?.current_raw_state).toBe('STANDBY_Z')
    expect(sdb?.current_tier).toBe('sleep')
  })

  test('includes device and pool from pool_memberships', async () => {
    const { app, db } = makeApp()
    seed(db)
    const disks = await (await get(app, '/api/disks')).json() as Array<{
      device: string; pool: string; label: string
    }>
    const sdb = disks.find(d => d.device === '/dev/sdb')
    expect(sdb?.pool).toBe('tank')
    expect(sdb?.label).toBe('tank-1')
  })
})

describe('GET /api/disks/:id/states', () => {
  test('returns paginated state history with raw_state and tier', async () => {
    const { app, db } = makeApp()
    seed(db)
    insertState(db, '/dev/sdb', 'IDLE_C', 'low_power', Math.floor(Date.now() / 1000) - 10)
    const diskId = (db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as { disk_id: number }).disk_id
    const rows = await (await get(app, `/api/disks/${diskId}/states?limit=1`)).json() as Array<{
      raw_state: string; tier: string
    }>
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row).toBeDefined()
    expect(row!.raw_state).toBe('IDLE_C')
    expect(row!.tier).toBe('low_power')
  })
})

describe('GET /api/events', () => {
  test('returns wake events with primary attribution', async () => {
    const { app, db } = makeApp()
    seed(db)
    const events = await (await get(app, '/api/events')).json() as Array<{
      waker_process: string; container_name: string; attribution_confidence: string
    }>
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event).toBeDefined()
    expect(event!.waker_process).toBe('php-fpm')
    expect(event!.container_name).toBe('nextcloud')
    expect(event!.attribution_confidence).toBe('high')
  })
})

describe('GET /api/stats', () => {
  test('returns tier-based drive counts', async () => {
    const { app, db } = makeApp()
    seed(db)
    const stats = await (await get(app, '/api/stats')).json() as Record<string, number>
    expect(stats.drives_sleeping).toBe(1)
    expect(stats.drives_spinning).toBe(1)
    expect(stats.drives_low_power).toBe(0)
  })

  test('includes top_waker_7d from wake_attributions', async () => {
    const { app, db } = makeApp()
    seed(db)
    const stats = await (await get(app, '/api/stats')).json() as { top_waker_7d: unknown }
    expect(stats.top_waker_7d).not.toBeNull()
  })
})

describe('GET /api/daemon', () => {
  test('returns online when daemon recently pinged daemon_status', async () => {
    const { app, db } = makeApp()
    const now = Math.floor(Date.now() / 1000)
    db.prepare('INSERT INTO daemon_status (id, last_ping) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ping=excluded.last_ping')
      .run(now - 10)
    const status = await (await get(app, '/api/daemon')).json() as { online: boolean; seconds_ago: number }
    expect(status.online).toBe(true)
    expect(status.seconds_ago).toBeLessThan(30)
  })

  test('returns offline when daemon has never pinged', async () => {
    const { app } = makeApp()
    const status = await (await get(app, '/api/daemon')).json() as { online: boolean; last_seen_at: null }
    expect(status.online).toBe(false)
    expect(status.last_seen_at).toBeNull()
  })

  test('returns offline when last ping is stale (> 3x ping_interval)', async () => {
    const { app, db } = makeApp()
    const stale = Math.floor(Date.now() / 1000) - 200
    db.prepare('INSERT INTO daemon_status (id, last_ping) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ping=excluded.last_ping')
      .run(stale)
    const status = await (await get(app, '/api/daemon')).json() as { online: boolean }
    expect(status.online).toBe(false)
  })
})

describe('PATCH /api/config', () => {
  test('writes and reads back config values', async () => {
    const { app } = makeApp()
    await app.fetch(new Request('http://localhost/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poll_interval_seconds: '60' }),
    }))
    const config = await (await get(app, '/api/config')).json() as Record<string, string>
    expect(config.poll_interval_seconds).toBe('60')
  })
})

describe('PATCH /api/config/devices/:id', () => {
  test('updates disk label', async () => {
    const { app, db } = makeApp()
    seed(db)
    const diskId = (db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as { disk_id: number }).disk_id
    await app.fetch(new Request(`http://localhost/api/config/devices/${diskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'renamed-drive' }),
    }))
    const row = db.prepare('SELECT label FROM disks WHERE id=?').get(diskId) as { label: string }
    expect(row.label).toBe('renamed-drive')
  })
})

describe('POST /api/control/sleep/:diskId', () => {
  // Each test swaps globalThis.fetch with a fake. Restore between tests so
  // an assertion failure in one doesn't leak the stub into the next.
  const originalFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = originalFetch })

  test('returns 404 when disk does not exist', async () => {
    const { app } = makeApp('/tmp/probe.sock')
    const resp = await app.fetch(new Request('http://localhost/api/control/sleep/999', { method: 'POST' }))
    expect(resp.status).toBe(404)
    const body = await resp.json() as { error: string }
    expect(body.error).toMatch(/not found/i)
  })

  test('returns 404 when disk has no active pool membership', async () => {
    const { app, db } = makeApp('/tmp/probe.sock')
    seed(db)
    const diskId = (db.prepare(
      'SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL'
    ).get('/dev/sdb') as { disk_id: number }).disk_id
    // Close the membership so the lookup returns null.
    db.prepare('UPDATE pool_memberships SET left_at = unixepoch() WHERE disk_id=?').run(diskId)

    const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }))
    expect(resp.status).toBe(404)
  })

  test('returns 503 when probe socket is not configured', async () => {
    const { app, db } = makeApp() // no probeSocket
    seed(db)
    const diskId = (db.prepare(
      'SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL'
    ).get('/dev/sdb') as { disk_id: number }).disk_id

    const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }))
    expect(resp.status).toBe(503)
    const body = await resp.json() as { error: string }
    expect(body.error).toMatch(/probe not configured/i)
  })

  test('proxies to probe and returns ok on success', async () => {
    const { app, db } = makeApp('/tmp/probe.sock')
    seed(db)
    const diskId = (db.prepare(
      'SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL'
    ).get('/dev/sdb') as { disk_id: number }).disk_id

    let capturedUrl: string | undefined
    let capturedInit: { method?: string; unix?: string } | undefined
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input.toString()
      capturedInit = init as typeof capturedInit
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch

    const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }))
    expect(resp.status).toBe(200)
    const body = await resp.json() as { ok: boolean }
    expect(body.ok).toBe(true)

    // Confirms the route used the configured probe socket and encoded the device path.
    expect(capturedUrl).toBe('http://unix/sleep?device=%2Fdev%2Fsdb')
    expect(capturedInit?.method).toBe('POST')
    expect(capturedInit?.unix).toBe('/tmp/probe.sock')
  })

  test('returns 500 with probe error body when probe returns non-2xx', async () => {
    const { app, db } = makeApp('/tmp/probe.sock')
    seed(db)
    const diskId = (db.prepare(
      'SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL'
    ).get('/dev/sdb') as { disk_id: number }).disk_id

    globalThis.fetch = (async () =>
      new Response('hdparm: failed to flush cache\n', { status: 500 })) as unknown as typeof fetch

    const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }))
    expect(resp.status).toBe(500)
    const body = await resp.json() as { error: string }
    expect(body.error).toBe('hdparm: failed to flush cache')
  })

  test('returns 502 when probe is unreachable', async () => {
    const { app, db } = makeApp('/tmp/probe.sock')
    seed(db)
    const diskId = (db.prepare(
      'SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL'
    ).get('/dev/sdb') as { disk_id: number }).disk_id

    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED: probe socket missing')
    }) as unknown as typeof fetch

    const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }))
    expect(resp.status).toBe(502)
    const body = await resp.json() as { error: string }
    expect(body.error).toMatch(/probe socket missing/)
  })
})
