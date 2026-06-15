import type { Database } from 'bun:sqlite'

// Pool membership intervals overlapping [from, to]. The timeline uses these to
// attribute each disk's state segments to the pool it was actually in at that
// time, so history doesn't retroactively move when a disk changes pools. #61
export function queryMemberships(db: Database, from: number, to: number): unknown[] {
  return db.prepare(`
    SELECT id, disk_id, pool, device, joined_at, left_at
    FROM pool_memberships
    WHERE joined_at <= ? AND (left_at IS NULL OR left_at >= ?)
    ORDER BY disk_id ASC, joined_at ASC
  `).all(to, from)
}
