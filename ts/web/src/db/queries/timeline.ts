import type { Database } from 'bun:sqlite'
import type { SessionRow, IoSessionRow } from '../index'

// getSessions returns daemon coverage sessions whose interval overlaps
// [from, to], each annotated with effective_end (ended_at ?? last_seen_at).
export function getSessions(db: Database, from: number, to: number): SessionRow[] {
  return db
    .prepare(`
    SELECT id, started_at, last_seen_at, ended_at,
           COALESCE(ended_at, last_seen_at) AS effective_end
    FROM daemon_sessions
    WHERE started_at <= ? AND COALESCE(ended_at, last_seen_at) >= ?
    ORDER BY started_at ASC
  `)
    .all(to, from) as SessionRow[]
}

// queryIoSessions returns IO activity sessions whose [started_at, ended_at]
// interval overlaps [from, to], optionally restricted to one pool, oldest-first.
export function queryIoSessions(
  db: Database,
  opts: { pool?: string | null; from: number; to: number },
): IoSessionRow[] {
  let q = 'SELECT * FROM io_sessions WHERE started_at <= ? AND ended_at >= ?'
  const params: (number | string)[] = [opts.to, opts.from]
  if (opts.pool) {
    q += ' AND pool = ?'
    params.push(opts.pool)
  }
  q += ' ORDER BY started_at ASC'
  return db.prepare(q).all(...params) as IoSessionRow[]
}

// Pool membership intervals overlapping [from, to]. The timeline uses these to
// attribute each disk's state segments to the pool it was actually in at that
// time, so history doesn't retroactively move when a disk changes pools. #61
export function queryMemberships(db: Database, from: number, to: number): unknown[] {
  return db
    .prepare(`
    SELECT id, disk_id, pool, device, joined_at, left_at
    FROM pool_memberships
    WHERE joined_at <= ? AND (left_at IS NULL OR left_at >= ?)
    ORDER BY disk_id ASC, joined_at ASC
  `)
    .all(to, from)
}
