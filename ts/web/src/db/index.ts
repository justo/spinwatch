import { Database } from 'bun:sqlite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import type { Tier } from '@spinwatch/hdddb'

// Attribution data for a single process observed writing around a wake event.
export type WakeAttribution = {
  process_name: string
  pid?: number | null
  container_id?: string | null
  container_name?: string | null
  pool?: string | null
  write_count: number
  first_write_at: number
  last_write_at: number
  confidence: 'high' | 'medium' | 'low' | 'unknown'
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  const schema = readFileSync(resolve(import.meta.dir, 'schema.sql'), 'utf8')
  db.exec(schema)
  // Migrate stale default: attribution_window_seconds was shipped as 5s, which
  // is too narrow for a 30s poll interval and causes ~83% unattributed wakes.
  // Only update the old default — user-set values are preserved.
  db.exec(`UPDATE config SET value = '90' WHERE key = 'attribution_window_seconds' AND value = '5'`)
  // issue #7: SMART snapshot at wake time (existing DBs; schema.sql covers fresh installs)
  try { db.exec(`ALTER TABLE wake_events ADD COLUMN power_on_hours INTEGER`) } catch {}
  try { db.exec(`ALTER TABLE wake_events ADD COLUMN load_cycle_count INTEGER`) } catch {}
  db.exec("INSERT OR IGNORE INTO config (key,value,updated_at) VALUES ('smart_attrs_on_wake','false',unixepoch())")
  return db
}

export function openMemoryDb(): Database {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const schema = readFileSync(resolve(import.meta.dir, 'schema.sql'), 'utf8')
  db.exec(schema)
  return db
}

// registerDisk upserts a physical disk and manages its pool membership.
//
// Lookup priority:
//   1. serial number (stable hardware identity)
//   2. current device path via open pool_memberships (serial-less drives)
//   3. INSERT new disk if not found by either
//
// Membership lifecycle:
//   - No open membership → INSERT new membership
//   - Same pool, different device path → UPDATE device (path reassigned on reboot)
//   - Different pool → close old membership, INSERT new one
//   - Same pool and device → no-op
export function registerDisk(db: Database, d: {
  device: string
  pool?: string | null
  model?: string | null
  serial?: string | null
  label?: string | null
  spec_id?: string | null
}): number {
  return (db.transaction(() => {
    let diskId: number | null = null

    // 1. Lookup by serial (stable across device-path changes)
    if (d.serial) {
      const row = db.prepare('SELECT id FROM disks WHERE serial = ?').get(d.serial) as { id: number } | null
      if (row) diskId = row.id
    }

    // 2. Fallback: lookup by current device path via active membership
    if (diskId === null) {
      const row = db.prepare(
        'SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL'
      ).get(d.device) as { disk_id: number } | null
      if (row) diskId = row.disk_id
    }

    // 3. New disk — insert it
    if (diskId === null) {
      const result = db.prepare(
        'INSERT INTO disks (model, serial, spec_id, label) VALUES (?, ?, ?, ?)'
      ).run(d.model ?? null, d.serial ?? null, d.spec_id ?? 'generic', d.label ?? null)
      diskId = Number(result.lastInsertRowid)
    } else {
      // Update mutable metadata only when caller provides a value (COALESCE keeps existing on null)
      db.prepare(`
        UPDATE disks SET
          model   = COALESCE(?, model),
          spec_id = COALESCE(?, spec_id),
          label   = COALESCE(?, label)
        WHERE id = ?
      `).run(d.model ?? null, d.spec_id ?? null, d.label ?? null, diskId)
    }

    // 4. Manage pool membership
    const pool = d.pool ?? ''
    const existing = db.prepare(
      'SELECT id, device, pool FROM pool_memberships WHERE disk_id = ? AND left_at IS NULL'
    ).get(diskId) as { id: number; device: string; pool: string } | null

    if (!existing) {
      db.prepare('INSERT INTO pool_memberships (disk_id, pool, device) VALUES (?, ?, ?)').run(diskId, pool, d.device)
    } else if (existing.pool !== pool) {
      const now = Math.floor(Date.now() / 1000)
      db.prepare('UPDATE pool_memberships SET left_at = ? WHERE id = ?').run(now, existing.id)
      db.prepare('INSERT INTO pool_memberships (disk_id, pool, device) VALUES (?, ?, ?)').run(diskId, pool, d.device)
    } else if (existing.device !== d.device) {
      db.prepare('UPDATE pool_memberships SET device = ? WHERE id = ?').run(d.device, existing.id)
    }

    return diskId
  }))()
}

// getDiskIdByDevice returns the disk_id for the disk currently at the given device path.
export function getDiskIdByDevice(db: Database, device: string): number | null {
  const row = db.prepare(
    'SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL'
  ).get(device) as { disk_id: number } | null
  return row ? row.disk_id : null
}

export function insertState(db: Database, device: string, rawState: string, tier: Tier, ts: number): number {
  const diskId = getDiskIdByDevice(db, device)
  if (diskId === null) throw new Error(`unknown device: ${device}`)
  db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, ?, ?, ?)').run(diskId, rawState, tier, ts)
  return diskId
}

// insertWake records a wake event and its attributions in a single transaction.
// Returns the disk_id and resolved woken_at so the caller can build an SSE event.
export function insertWake(db: Database, payload: {
  device: string
  woken_at?: number
  attributions?: WakeAttribution[]
  power_on_hours?: number | null
  load_cycle_count?: number | null
}): { diskId: number; wokenAt: number; wakeEventId: number } {
  const diskId = getDiskIdByDevice(db, payload.device)
  if (diskId === null) throw new Error(`unknown device: ${payload.device}`)

  return db.transaction(() => {
    const wokenAt = payload.woken_at ?? Math.floor(Date.now() / 1000)
    const result = db.prepare(
      'INSERT INTO wake_events (disk_id, woken_at, power_on_hours, load_cycle_count) VALUES (?, ?, ?, ?)'
    ).run(diskId, wokenAt, payload.power_on_hours ?? null, payload.load_cycle_count ?? null)
    const wakeEventId = Number(result.lastInsertRowid)

    if (payload.attributions && payload.attributions.length > 0) {
      const stmt = db.prepare(`
        INSERT INTO wake_attributions
          (wake_event_id, process_name, pid, container_id, container_name, pool,
           write_count, first_write_at, last_write_at, confidence)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const a of payload.attributions) {
        stmt.run(
          wakeEventId, a.process_name, a.pid ?? null, a.container_id ?? null,
          a.container_name ?? null, a.pool ?? null, a.write_count,
          a.first_write_at, a.last_write_at, a.confidence,
        )
      }
    }
    return { diskId, wokenAt, wakeEventId }
  })()
}

export function getConfig(db: Database): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[]
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

// getWatchedDevices returns device paths of all disks with an active pool membership.
export function getWatchedDevices(db: Database): string[] {
  return (db.prepare('SELECT device FROM pool_memberships WHERE left_at IS NULL').all() as { device: string }[]).map(r => r.device)
}
