import { Database } from 'bun:sqlite'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import type { Tier } from '../specs'

export type Disk = {
  id: number
  device: string
  label: string | null
  pool: string | null
  model: string | null
  serial: string | null
  spec_id: string | null
  watched: number
  created_at: number
}

export type DiskState = {
  id: number
  disk_id: number
  raw_state: string
  tier: Tier
  recorded_at: number
}

export type WakeEvent = {
  id: number
  disk_id: number
  woken_at: number
  waker_pid: number | null
  waker_process: string | null
  waker_path: string | null
  container_id: string | null
  container_name: string | null
  attribution_confidence: 'high' | 'medium' | 'low' | 'unknown' | null
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  const schema = readFileSync(resolve(import.meta.dir, '../../../schema/schema.sql'), 'utf8')
  db.exec(schema)
  return db
}

export function openMemoryDb(): Database {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  const schema = readFileSync(resolve(import.meta.dir, '../../../schema/schema.sql'), 'utf8')
  db.exec(schema)
  return db
}

export function upsertDisk(db: Database, d: {
  device: string
  label?: string
  pool?: string
  model?: string
  serial?: string
  spec_id?: string
}) {
  db.prepare(`
    INSERT INTO disks (device, label, pool, model, serial, spec_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(device) DO UPDATE SET
      label   = excluded.label,
      pool    = excluded.pool,
      model   = excluded.model,
      serial  = excluded.serial,
      spec_id = excluded.spec_id
  `).run(d.device, d.label ?? null, d.pool ?? null, d.model ?? null, d.serial ?? null, d.spec_id ?? null)
}

export function insertState(db: Database, device: string, rawState: string, tier: Tier, ts: number): number {
  const disk = db.prepare('SELECT id FROM disks WHERE device = ?').get(device) as { id: number } | null
  if (!disk) throw new Error(`unknown device: ${device}`)
  db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, ?, ?, ?)').run(disk.id, rawState, tier, ts)
  return disk.id
}

export function insertWake(db: Database, payload: { device: string } & Partial<Omit<WakeEvent, 'id' | 'disk_id'>>) {
  const disk = db.prepare('SELECT id FROM disks WHERE device = ?').get(payload.device) as { id: number } | null
  if (!disk) throw new Error(`unknown device: ${payload.device}`)
  db.prepare(`
    INSERT INTO wake_events
      (disk_id, woken_at, waker_pid, waker_process, waker_path, container_id, container_name, attribution_confidence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    disk.id,
    payload.woken_at ?? Math.floor(Date.now() / 1000),
    payload.waker_pid ?? null,
    payload.waker_process ?? null,
    payload.waker_path ?? null,
    payload.container_id ?? null,
    payload.container_name ?? null,
    payload.attribution_confidence ?? 'unknown',
  )
}

export function insertLoadCycle(db: Database, device: string, count: number, ts: number) {
  const disk = db.prepare('SELECT id FROM disks WHERE device = ?').get(device) as { id: number } | null
  if (!disk) throw new Error(`unknown device: ${device}`)
  db.prepare('INSERT INTO load_cycles (disk_id, count, recorded_at) VALUES (?, ?, ?)').run(disk.id, count, ts)
}

export function getConfig(db: Database): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[]
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

export function getWatchedDevices(db: Database): string[] {
  return (db.prepare('SELECT device FROM disks WHERE watched = 1').all() as { device: string }[]).map(r => r.device)
}
