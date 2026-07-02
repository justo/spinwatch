import type { Database } from 'bun:sqlite'

export type DaemonStatus = {
  online: boolean
  last_seen_at: number | null
  seconds_ago: number | null
  // undefined = daemon hasn't reported yet; null = disabled; string[] = enabled
  fatrace_paths: string[] | null | undefined
}

// Poll-loop liveness from daemon_status (table name kept for migration
// compatibility; the row is now stamped by web's in-process heartbeat ticker).
// "online" means the last ping is within 3 ping intervals.
export function getDaemonStatus(db: Database): DaemonStatus {
  const pingRow = db.prepare('SELECT last_ping FROM daemon_status WHERE id=1').get() as {
    last_ping: number
  } | null
  const pingIntervalRow = db
    .prepare("SELECT value FROM config WHERE key='ping_interval_seconds'")
    .get() as { value: string } | null
  const fatraceRow = db
    .prepare("SELECT value FROM config WHERE key='daemon_fatrace_paths'")
    .get() as { value: string } | null
  const lastSeenAt = pingRow?.last_ping ?? null
  const pingInterval = parseInt(pingIntervalRow?.value ?? '5')
  const now = Math.floor(Date.now() / 1000)
  const secondsAgo = lastSeenAt !== null ? now - lastSeenAt : null
  const online = secondsAgo !== null && secondsAgo < pingInterval * 3
  const fatrace_paths: string[] | null | undefined = fatraceRow
    ? JSON.parse(fatraceRow.value)
    : undefined
  return { online, last_seen_at: lastSeenAt, seconds_ago: secondsAgo, fatrace_paths }
}
