import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { runMigrations, migrations } from './migrations'
import { openMemoryDb } from './index'

function hasColumn(db: Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  return cols.some(c => c.name === column)
}

describe('runMigrations', () => {
  test('records every migration on a fresh DB', () => {
    const db = openMemoryDb()
    const ids = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[]).map(r => r.id)
    expect(ids).toEqual(migrations.map(m => m.id))
  })

  test('produces the full current schema on a fresh DB', () => {
    const db = openMemoryDb()
    expect(hasColumn(db, 'wake_events', 'power_on_hours')).toBe(true)
    expect(hasColumn(db, 'wake_events', 'load_cycle_count')).toBe(true)
    const cfg = db.prepare("SELECT value FROM config WHERE key = 'smart_attrs_on_wake'").get() as { value: string } | null
    expect(cfg?.value).toBe('false')
  })

  test('creates the daemon_sessions coverage table', () => {
    const db = openMemoryDb()
    for (const col of ['id', 'started_at', 'last_seen_at', 'ended_at']) {
      expect(hasColumn(db, 'daemon_sessions', col)).toBe(true)
    }
  })

  test('upgrades a legacy DB to add daemon_sessions', () => {
    // A pre-#61 DB has no daemon_sessions table and no schema_migrations.
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))')

    runMigrations(db)

    expect(hasColumn(db, 'daemon_sessions', 'last_seen_at')).toBe(true)
  })

  test('is idempotent — a second run applies nothing and adds no duplicate rows', () => {
    const db = openMemoryDb()
    const before = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }
    expect(() => runMigrations(db)).not.toThrow()
    const after = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }
    expect(after.n).toBe(before.n)
  })

  test('upgrades a legacy DB that predates the framework', () => {
    // Simulate a pre-#7 DB: tables exist but lack the SMART columns and the
    // schema_migrations tracking table, and carry the stale 5s default.
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('CREATE TABLE disks (id INTEGER PRIMARY KEY)')
    db.exec('CREATE TABLE wake_events (id INTEGER PRIMARY KEY, disk_id INTEGER, woken_at INTEGER)')
    db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))')
    db.exec("INSERT INTO config (key, value) VALUES ('attribution_window_seconds', '5')")

    runMigrations(db)

    expect(hasColumn(db, 'wake_events', 'power_on_hours')).toBe(true)
    expect(hasColumn(db, 'wake_events', 'load_cycle_count')).toBe(true)
    const win = db.prepare("SELECT value FROM config WHERE key = 'attribution_window_seconds'").get() as { value: string }
    expect(win.value).toBe('90')
    const ids = (db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[]).map(r => r.id)
    expect(ids).toEqual(migrations.map(m => m.id))
  })

  test('preserves a user-set attribution_window_seconds', () => {
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))')
    db.exec("INSERT INTO config (key, value) VALUES ('attribution_window_seconds', '42')")

    runMigrations(db)

    const win = db.prepare("SELECT value FROM config WHERE key = 'attribution_window_seconds'").get() as { value: string }
    expect(win.value).toBe('42')
  })

  test('applies only pending migrations when some are already recorded', () => {
    const db = openMemoryDb()
    db.exec('DROP TABLE schema_migrations')
    let calls = 0
    const defs = [
      { id: 1, name: 'one', up: () => { calls++ } },
      { id: 2, name: 'two', up: () => { calls++ } },
    ]
    runMigrations(db, defs)            // both run → calls = 2
    runMigrations(db, [...defs, { id: 3, name: 'three', up: () => { calls++ } }]) // only #3 runs → calls = 3
    expect(calls).toBe(3)
  })
})
