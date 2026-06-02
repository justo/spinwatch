import { describe, test, expect } from 'bun:test'
import { openMemoryDb } from '../db'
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
