import { Database } from 'bun:sqlite'
import type { Tier } from '@spinwatch/hdddb'
import { runMigrations } from './migrations'

// Attribution data for a single process observed touching the pool around a
// wake event.
export type WakeAttribution = {
  process_name: string
  pid?: number | null
  container_id?: string | null
  container_name?: string | null
  pool?: string | null
  source?: 'file' | 'zfs'   // which sensor produced it; defaults to 'file'
  read_count: number
  write_count: number
  first_event_at: number
  last_event_at: number
  confidence: 'high' | 'medium' | 'low' | 'unknown'
  // Provenance (#56) — why this attribution exists. All optional/nullable.
  raw_process_name?: string | null   // comm as captured, before enrichment
  enrichment_source?: string | null  // which enricher produced the identity
  dataset?: string | null            // resolved ZFS dataset
  score?: number | null              // raw composite score behind the label
  is_primary?: boolean               // chosen as the wake's primary cause
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  runMigrations(db)
  return db
}

export function openMemoryDb(): Database {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  runMigrations(db)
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

// A member drive of a wake event, with the SMART snapshot captured for it at
// wake time. SMART attrs are per-disk, so they live on the join row, not the
// shared wake_events row.
export type WakeMember = {
  device: string
  power_on_hours?: number | null
  load_cycle_count?: number | null
}

// insertWake records one wake event (a vdev wake) and its member disks +
// attributions in a single transaction. Drives that woke together in the same
// poll tick share one event; each contributes a wake_event_disks row. Returns
// the resolved woken_at and the member disk_ids so the caller can build an SSE
// event.
//
// `device` (single-drive form) is accepted as sugar for `disks: [{ device }]`.
export function insertWake(db: Database, payload: {
  pool?: string | null
  woken_at?: number
  disks?: WakeMember[]
  attributions?: WakeAttribution[]
  // Single-drive convenience form (equivalent to disks: [{ device, ... }]).
  device?: string
  power_on_hours?: number | null
  load_cycle_count?: number | null
}): { diskIds: number[]; wokenAt: number; wakeEventId: number } {
  const members: WakeMember[] = payload.disks ?? (payload.device
    ? [{ device: payload.device, power_on_hours: payload.power_on_hours, load_cycle_count: payload.load_cycle_count }]
    : [])
  if (members.length === 0) throw new Error('insertWake: no member disks')

  const resolved = members.map(m => {
    const diskId = getDiskIdByDevice(db, m.device)
    if (diskId === null) throw new Error(`unknown device: ${m.device}`)
    return { ...m, diskId }
  })

  return db.transaction(() => {
    const wokenAt = payload.woken_at ?? Math.floor(Date.now() / 1000)
    const result = db.prepare(
      'INSERT INTO wake_events (woken_at, pool) VALUES (?, ?)'
    ).run(wokenAt, payload.pool ?? '')
    const wakeEventId = Number(result.lastInsertRowid)

    const memberStmt = db.prepare(
      'INSERT INTO wake_event_disks (wake_event_id, disk_id, power_on_hours, load_cycle_count) VALUES (?, ?, ?, ?)'
    )
    for (const m of resolved) {
      memberStmt.run(wakeEventId, m.diskId, m.power_on_hours ?? null, m.load_cycle_count ?? null)
    }

    if (payload.attributions && payload.attributions.length > 0) {
      const stmt = db.prepare(`
        INSERT INTO wake_attributions
          (wake_event_id, process_name, pid, container_id, container_name, pool, source,
           read_count, write_count, first_event_at, last_event_at, confidence,
           raw_process_name, enrichment_source, dataset, score, is_primary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const a of payload.attributions) {
        stmt.run(
          wakeEventId, a.process_name, a.pid ?? null, a.container_id ?? null,
          a.container_name ?? null, a.pool ?? null, a.source ?? 'file',
          a.read_count, a.write_count,
          a.first_event_at, a.last_event_at, a.confidence,
          a.raw_process_name ?? null, a.enrichment_source ?? null, a.dataset ?? null,
          a.score ?? null, a.is_primary ? 1 : 0,
        )
      }
    }
    return { diskIds: resolved.map(m => m.diskId), wokenAt, wakeEventId }
  })()
}

// ── Daemon coverage sessions ─────────────────────────────────────────────────
// One row per poll-loop lifetime. Lets the timeline tell apart "drive held a
// single state for hours" from "the daemon was down" (a real gap). See #61.

export type DiskStateRow = {
  id: number
  disk_id: number
  raw_state: string
  tier: Tier
  recorded_at: number
}

export type SessionRow = {
  id: number
  started_at: number
  last_seen_at: number
  ended_at: number | null
  effective_end: number   // ended_at ?? last_seen_at — when coverage actually ends
}

// startSession opens a coverage session and returns its id.
export function startSession(db: Database): number {
  const r = db.prepare(
    'INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (unixepoch(), unixepoch())'
  ).run()
  return Number(r.lastInsertRowid)
}

// touchSession bumps last_seen_at; the heartbeat calls this so coverage tracks
// liveness even when no shutdown is ever observed (hard kill / OOM / power loss).
export function touchSession(db: Database, id: number): void {
  db.prepare('UPDATE daemon_sessions SET last_seen_at = unixepoch() WHERE id = ?').run(id)
}

// endSession stamps a precise ended_at on graceful shutdown.
export function endSession(db: Database, id: number): void {
  db.prepare('UPDATE daemon_sessions SET ended_at = unixepoch(), last_seen_at = unixepoch() WHERE id = ?').run(id)
}

// getSessions returns sessions whose coverage interval overlaps [from, to],
// each annotated with effective_end (ended_at ?? last_seen_at).
export function getSessions(db: Database, from: number, to: number): SessionRow[] {
  const rows = db.prepare(`
    SELECT id, started_at, last_seen_at, ended_at,
           COALESCE(ended_at, last_seen_at) AS effective_end
    FROM daemon_sessions
    WHERE started_at <= ? AND COALESCE(ended_at, last_seen_at) >= ?
    ORDER BY started_at ASC
  `).all(to, from) as SessionRow[]
  return rows
}

// queryDiskStates returns a disk's state rows newest-first. When `from` is set,
// it also returns the single most recent transition *before* the window as a
// carry-in anchor, so a window containing no transitions (an always-spinning
// drive) still knows what state to paint. The anchor is the oldest row returned.
export function queryDiskStates(
  db: Database,
  diskId: number,
  opts: { from?: number; to?: number; limit?: number },
): DiskStateRow[] {
  const limit = Math.min(opts.limit ?? 200, 1000)

  let q = 'SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states WHERE disk_id = ?'
  const params: number[] = [diskId]
  if (opts.from !== undefined) { q += ' AND recorded_at >= ?'; params.push(opts.from) }
  if (opts.to   !== undefined) { q += ' AND recorded_at <= ?'; params.push(opts.to) }
  q += ` ORDER BY recorded_at DESC LIMIT ${limit}`
  const rows = db.prepare(q).all(...params) as DiskStateRow[]

  if (opts.from !== undefined) {
    const anchor = db.prepare(`
      SELECT id, disk_id, raw_state, tier, recorded_at FROM disk_states
      WHERE disk_id = ? AND recorded_at < ?
      ORDER BY recorded_at DESC LIMIT 1
    `).get(diskId, opts.from) as DiskStateRow | null
    if (anchor) rows.push(anchor)
  }

  return rows
}

// pruneRetention deletes time-series rows older than `retentionDays`, the
// data-retention enforcement the schema's `retention_days` setting always
// implied but nothing acted on (issue #32). disk_states are pruned by
// recorded_at and wake_events by woken_at; wake_attributions follow their
// wake_event via ON DELETE CASCADE. Physical disks, pool memberships, and
// daemon sessions are never touched. retentionDays <= 0 means "keep forever"
// and prunes nothing. Returns the row counts deleted.
export function pruneRetention(
  db: Database,
  retentionDays: number,
  now: number = Math.floor(Date.now() / 1000),
): { states: number; wakes: number } {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { states: 0, wakes: 0 }
  }
  const cutoff = now - retentionDays * 86_400
  return db.transaction(() => {
    const states = db.prepare('DELETE FROM disk_states WHERE recorded_at < ?').run(cutoff).changes
    // Count wake_events explicitly rather than via `.changes`: a wake's member
    // rows (wake_event_disks) and attributions cascade-delete, and bun's
    // `.changes` includes those cascaded rows — which would overcount wakes.
    const wakes = (db.prepare('SELECT COUNT(*) AS n FROM wake_events WHERE woken_at < ?')
      .get(cutoff) as { n: number }).n
    db.prepare('DELETE FROM wake_events WHERE woken_at < ?').run(cutoff)
    return { states: Number(states), wakes: Number(wakes) }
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
