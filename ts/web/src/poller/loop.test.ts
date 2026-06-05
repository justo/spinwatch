import { describe, test, expect } from 'bun:test'
import { openMemoryDb, registerDisk, insertState } from '../db'
import { EventStream } from '../stream'
import { startPoller } from './loop'
import type { ProbeClient } from './probe-client'

const silent = { info() {}, warn() {}, error() {} }

// Minimal structural ProbeClient: enough for the loop to reach `started`.
function fakeProbe(): ProbeClient {
  return {
    describe: () => 'fake',
    drives: async () => [],
    health: async () => ({
      ok: true, watch_paths: [], event_buffer_size: 0,
      event_buffer_capacity: 0, monitored_devices: [],
    }),
    eventsQuery: async () => [],
    attrs: async () => ({}),
    sleep: async () => {},
  } as unknown as ProbeClient
}

describe('poller coverage sessions', () => {
  test('opens a coverage session on start and ends it on stop', async () => {
    const db = openMemoryDb()
    const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent })
    await handle.started

    const open = db.prepare('SELECT id, ended_at FROM daemon_sessions').all() as
      { id: number; ended_at: number | null }[]
    expect(open).toHaveLength(1)
    expect(open[0]!.ended_at).toBeNull()

    await handle.stop()
    const ended = db.prepare('SELECT ended_at FROM daemon_sessions WHERE id=?').get(open[0]!.id) as
      { ended_at: number | null }
    expect(ended.ended_at).not.toBeNull()
  })
})

describe('poller retention prune', () => {
  function setRetention(db: ReturnType<typeof openMemoryDb>, days: number): void {
    db.prepare('UPDATE config SET value = ? WHERE key = ?').run(String(days), 'retention_days')
  }

  test('prunes records older than retention_days on start', async () => {
    const db = openMemoryDb()
    setRetention(db, 90)
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const now = Math.floor(Date.now() / 1000)
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', now - 200 * 86_400) // older than 90d
    insertState(db, '/dev/sda', 'IDLE_A', 'spinning', now - 1 * 86_400)   // recent

    const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent })
    await handle.started
    await handle.stop()

    const rows = db.prepare('SELECT recorded_at FROM disk_states').all() as { recorded_at: number }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.recorded_at).toBe(now - 1 * 86_400)
  })

  test('keeps everything when retention_days is 0 (the default)', async () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const now = Math.floor(Date.now() / 1000)
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', now - 200 * 86_400) // ancient, but kept forever
    insertState(db, '/dev/sda', 'IDLE_A', 'spinning', now - 1 * 86_400)

    const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent })
    await handle.started
    await handle.stop()

    const rows = db.prepare('SELECT recorded_at FROM disk_states').all() as { recorded_at: number }[]
    expect(rows).toHaveLength(2)
  })
})
