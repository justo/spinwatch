import { describe, test, expect } from 'bun:test'
import { openMemoryDb, registerDisk, insertState } from './index'
import {
  startSession, touchSession, endSession, getSessions, queryDiskStates,
  pruneRetention,
} from './index'

function diskIdFor(db: ReturnType<typeof openMemoryDb>, device: string): number {
  return (db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL')
    .get(device) as { disk_id: number }).disk_id
}

describe('daemon_sessions helpers', () => {
  test('startSession inserts an open session and returns its id', () => {
    const db = openMemoryDb()
    const id = startSession(db)
    const row = db.prepare('SELECT * FROM daemon_sessions WHERE id=?').get(id) as
      { started_at: number; last_seen_at: number; ended_at: number | null }
    expect(row.ended_at).toBeNull()
    expect(row.last_seen_at).toBe(row.started_at)
  })

  test('touchSession advances last_seen_at without ending the session', () => {
    const db = openMemoryDb()
    const id = startSession(db)
    db.prepare('UPDATE daemon_sessions SET last_seen_at=started_at-100 WHERE id=?').run(id)
    touchSession(db, id)
    const row = db.prepare('SELECT last_seen_at, started_at, ended_at FROM daemon_sessions WHERE id=?').get(id) as
      { last_seen_at: number; started_at: number; ended_at: number | null }
    expect(row.last_seen_at).toBeGreaterThanOrEqual(row.started_at)
    expect(row.ended_at).toBeNull()
  })

  test('endSession stamps ended_at', () => {
    const db = openMemoryDb()
    const id = startSession(db)
    endSession(db, id)
    const row = db.prepare('SELECT ended_at FROM daemon_sessions WHERE id=?').get(id) as { ended_at: number | null }
    expect(row.ended_at).not.toBeNull()
  })

  test('getSessions returns only sessions overlapping the window, with effective end', () => {
    const db = openMemoryDb()
    // A: [100,200] fully before window. B: [250,350] inside. C: open, last_seen 450.
    db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (1,100,200,200)').run()
    db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (2,250,350,350)').run()
    db.prepare('INSERT INTO daemon_sessions (id, started_at, last_seen_at, ended_at) VALUES (3,400,450,NULL)').run()

    const rows = getSessions(db, 300, 500)
    const ids = rows.map(r => r.id).sort()
    expect(ids).toEqual([2, 3])
    // effective end = ended_at ?? last_seen_at
    expect(rows.find(r => r.id === 2)!.effective_end).toBe(350)
    expect(rows.find(r => r.id === 3)!.effective_end).toBe(450)
  })
})

describe('pruneRetention', () => {
  const DAY = 86_400
  const NOW = 1_000_000_000

  function countOf(db: ReturnType<typeof openMemoryDb>, table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  }

  function seed(db: ReturnType<typeof openMemoryDb>): number {
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 100 * DAY)  // old
    insertState(db, '/dev/sda', 'IDLE_A', 'spinning', NOW - 10 * DAY)   // recent
    db.prepare('INSERT INTO wake_events (disk_id, woken_at) VALUES (?, ?)').run(id, NOW - 100 * DAY)
    db.prepare('INSERT INTO wake_events (disk_id, woken_at) VALUES (?, ?)').run(id, NOW - 10 * DAY)
    return id
  }

  test('deletes rows older than the cutoff and keeps recent ones', () => {
    const db = openMemoryDb()
    seed(db)
    const res = pruneRetention(db, 90, NOW)
    expect(res).toEqual({ states: 1, wakes: 1 })
    expect(countOf(db, 'disk_states')).toBe(1)
    expect(countOf(db, 'wake_events')).toBe(1)
  })

  test('cascades deletes to wake_attributions', () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    const r = db.prepare('INSERT INTO wake_events (disk_id, woken_at) VALUES (?, ?)').run(id, NOW - 100 * DAY)
    const weId = Number(r.lastInsertRowid)
    db.prepare(`
      INSERT INTO wake_attributions
        (wake_event_id, process_name, pool, write_count, first_write_at, last_write_at, confidence)
      VALUES (?, 'smbd', 'tank', 1, ?, ?, 'high')
    `).run(weId, NOW - 100 * DAY, NOW - 100 * DAY)

    pruneRetention(db, 90, NOW)
    expect(countOf(db, 'wake_attributions')).toBe(0)
  })

  test('retentionDays <= 0 keeps everything', () => {
    const db = openMemoryDb()
    seed(db)
    expect(pruneRetention(db, 0, NOW)).toEqual({ states: 0, wakes: 0 })
    expect(countOf(db, 'disk_states')).toBe(2)
    expect(countOf(db, 'wake_events')).toBe(2)
  })

  test('never touches disks or pool_memberships', () => {
    const db = openMemoryDb()
    seed(db)
    pruneRetention(db, 90, NOW)
    expect(countOf(db, 'disks')).toBe(1)
    expect(countOf(db, 'pool_memberships')).toBe(1)
  })
})

describe('queryDiskStates carry-in anchor', () => {
  test('returns the most recent state before `from` as a carry-in anchor', () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    // One transition well before the window; nothing inside it.
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 1000)

    const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.raw_state).toBe('ACTIVE')
    expect(rows[0]!.recorded_at).toBe(1000)
  })

  test('anchor precedes in-window rows and ordering is newest-first', () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    insertState(db, '/dev/sda', 'ACTIVE',    'spinning', 1000)   // anchor (before from)
    insertState(db, '/dev/sda', 'IDLE_A',    'spinning', 5200)   // in window
    insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep',    5800)   // in window

    const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 })
    expect(rows.map(r => r.recorded_at)).toEqual([5800, 5200, 1000])
    expect(rows[rows.length - 1]!.recorded_at).toBe(1000) // anchor is oldest
  })

  test('no anchor row when a transition exists exactly at `from`', () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 5000)
    const rows = queryDiskStates(db, id, { from: 5000, to: 6000, limit: 100 })
    // The row at `from` is in-window; there is nothing strictly before it.
    expect(rows).toHaveLength(1)
    expect(rows[0]!.recorded_at).toBe(5000)
  })

  test('without `from`, behaves as a plain newest-first window (no anchor query)', () => {
    const db = openMemoryDb()
    registerDisk(db, { device: '/dev/sda', pool: 'tank' })
    const id = diskIdFor(db, '/dev/sda')
    insertState(db, '/dev/sda', 'ACTIVE', 'spinning', 1000)
    insertState(db, '/dev/sda', 'IDLE_A', 'spinning', 2000)
    const rows = queryDiskStates(db, id, { limit: 100 })
    expect(rows.map(r => r.recorded_at)).toEqual([2000, 1000])
  })
})
