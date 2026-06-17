import path from 'path'
import { existsSync } from 'fs'

// Probe log files are JSON-per-line, rotated as probe.log{,.1,.2,.3}.
export type LogEntry = { time: number; level: string; msg: string; attrs?: Record<string, unknown> }

const BASE_KEYS = new Set(['time', 'level', 'msg'])

// Parse one JSON log line into a LogEntry, or null if it isn't a valid entry.
// Non-base fields are collected under `attrs`.
export function parseLine(line: string): LogEntry | null {
  try {
    const e = JSON.parse(line) as Record<string, unknown>
    const timeMs = new Date(e.time as string).getTime()
    if (!isFinite(timeMs)) return null
    const attrs = Object.fromEntries(Object.entries(e).filter(([k]) => !BASE_KEYS.has(k)))
    return {
      time:  timeMs,
      level: ((e.level as string) ?? 'INFO').toUpperCase(),
      msg:   (e.msg as string) ?? '',
      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    }
  } catch { return null }
}

// Existing log files newest-first (current then rotated backups) — the read
// order for cursor pagination.
export function logFilesNewestFirst(logDir: string): string[] {
  const base = path.join(logDir, 'probe.log')
  return [base, base + '.1', base + '.2', base + '.3'].filter(f => existsSync(f))
}

// Existing log files oldest-first (rotated backups then current) — the order a
// full download concatenates them in.
export function logFilesOldestFirst(logDir: string): string[] {
  const base = path.join(logDir, 'probe.log')
  return [base + '.3', base + '.2', base + '.1', base].filter(f => existsSync(f))
}

// Read up to `limit` entries newest-first across the rotated files, applying the
// cursor (`before`, exclusive Unix ms) and optional level filter. `has_more`
// signals another page is available.
export async function readLogEntries(
  logDir: string,
  opts: { limit: number; before: number | null; level: string | null },
): Promise<{ entries: LogEntry[]; has_more: boolean }> {
  const { limit, before, level } = opts
  const results: LogEntry[] = []
  let done = false

  for (const file of logFilesNewestFirst(logDir)) {
    if (done) break
    const text = await Bun.file(file).text().catch(() => '')
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim()
      if (!line) continue
      const entry = parseLine(line)
      if (!entry) continue
      if (before !== null && entry.time >= before) continue
      if (level && entry.level.toLowerCase() !== level) continue
      results.push(entry)
      if (results.length > limit) { done = true; break }
    }
  }

  return { entries: results.slice(0, limit), has_more: results.length > limit }
}
