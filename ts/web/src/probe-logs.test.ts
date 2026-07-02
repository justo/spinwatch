import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readLogEntries } from './probe-logs'

// One slog-style JSON line.
function line(
  time: string,
  level: string,
  msg: string,
  attrs: Record<string, unknown> = {},
): string {
  return JSON.stringify({ time, level, msg, ...attrs })
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'probe-logs-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('readLogEntries level filter', () => {
  // The bug in #96: rare non-INFO lines live in an older rotated file, outside the
  // newest-N window. A level filter must still reach them.
  test('finds a WARN buried in a rotated file behind a flood of INFO', async () => {
    const infoLines = Array.from({ length: 600 }, (_, i) =>
      line(`2026-06-25T04:00:${String(i % 60).padStart(2, '0')}.000Z`, 'INFO', `poll ${i}`),
    )
    // Current file is all INFO; the lone WARN sits in the rotated backup.
    writeFileSync(join(dir, 'probe.log'), infoLines.join('\n') + '\n')
    writeFileSync(
      join(dir, 'probe.log.1'),
      line('2026-06-25T03:00:00.000Z', 'WARN', 'disk getting warm') + '\n',
    )

    const all = await readLogEntries(dir, { limit: 500, before: null, level: null })
    expect(all.entries.some((e) => e.level === 'WARN')).toBe(false) // outside the window

    const warns = await readLogEntries(dir, { limit: 500, before: null, level: 'warn' })
    expect(warns.entries).toHaveLength(1)
    expect(warns.entries[0]).toMatchObject({ level: 'WARN', msg: 'disk getting warm' })
  })
})

describe('readLogEntries search filter', () => {
  beforeEach(() => {
    writeFileSync(
      join(dir, 'probe.log'),
      [
        line('2026-06-25T04:00:00.000Z', 'INFO', 'poll complete', { drives: 4 }),
        line('2026-06-25T04:00:01.000Z', 'INFO', 'spun up /dev/sdb', { serial: 'WFN0ABCD' }),
      ].join('\n') + '\n',
    )
    writeFileSync(
      join(dir, 'probe.log.1'),
      line('2026-06-25T03:00:00.000Z', 'ERROR', 'smartctl failed', { device: '/dev/sdb' }) + '\n',
    )
  })

  test('matches on the message body', async () => {
    const res = await readLogEntries(dir, {
      limit: 500,
      before: null,
      level: null,
      search: 'spun up',
    })
    expect(res.entries).toHaveLength(1)
    expect(res.entries[0]!.msg).toBe('spun up /dev/sdb')
  })

  test('matches on an attribute value, across rotated files', async () => {
    const res = await readLogEntries(dir, {
      limit: 500,
      before: null,
      level: null,
      search: '/dev/sdb',
    })
    // Appears as the msg of one entry and the `device` attr of another (older file).
    expect(res.entries.map((e) => e.msg).sort()).toEqual(['smartctl failed', 'spun up /dev/sdb'])
  })

  test('is case-insensitive', async () => {
    const res = await readLogEntries(dir, {
      limit: 500,
      before: null,
      level: null,
      search: 'SMARTCTL',
    })
    expect(res.entries).toHaveLength(1)
    expect(res.entries[0]!.level).toBe('ERROR')
  })

  test('combines level and search', async () => {
    const res = await readLogEntries(dir, {
      limit: 500,
      before: null,
      level: 'error',
      search: '/dev/sdb',
    })
    expect(res.entries).toHaveLength(1)
    expect(res.entries[0]).toMatchObject({ level: 'ERROR', msg: 'smartctl failed' })
  })

  test('returns nothing when the term is absent', async () => {
    const res = await readLogEntries(dir, {
      limit: 500,
      before: null,
      level: null,
      search: 'nonexistent',
    })
    expect(res.entries).toHaveLength(0)
  })
})
