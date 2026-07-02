import { describe, test, expect } from 'bun:test'
import { buildJournalAttributions } from './journal'
import type { JournalEntry } from '../../probe-client'

const WAKE = new Date('2026-06-09T12:00:00Z')
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000)

function entry(comm: string, offsetSec: number, opts: Partial<JournalEntry> = {}): JournalEntry {
  return {
    at: new Date((WAKE_UNIX + offsetSec) * 1000).toISOString(),
    unit: opts.unit ?? `${comm}.service`,
    comm,
    pid: opts.pid ?? 0,
    message: opts.message ?? '',
  }
}

describe('buildJournalAttributions', () => {
  test('empty input → empty output', () => {
    expect(buildJournalAttributions([], WAKE, 'tank')).toEqual([])
  })

  test('collapses entries by daemon, tagged source=journal at medium confidence', () => {
    const attrs = buildJournalAttributions(
      [entry('smartd', -20, { pid: 811 }), entry('smartd', -3)],
      WAKE,
      'tank',
    )

    expect(attrs).toEqual([
      {
        process_name: 'smartd',
        pid: 811,
        container_id: null,
        container_name: null,
        pool: 'tank',
        source: 'journal',
        read_count: 0,
        write_count: 0,
        first_event_at: WAKE_UNIX - 20,
        last_event_at: WAKE_UNIX - 3,
        confidence: 'medium', // circumstantial, never 'high'
        detail: 'smartd.service', // representative line nearest the wake
      },
    ])
  })

  test('one attribution per daemon', () => {
    const attrs = buildJournalAttributions(
      [entry('smartd', -10), entry('middlewared', -5), entry('smartd', -2)],
      WAKE,
      'tank',
    )
    expect(attrs.map((a) => a.process_name).sort()).toEqual(['middlewared', 'smartd'])
    expect(attrs.every((a) => a.source === 'journal')).toBe(true)
  })

  test('daemon seen only after the wake is low confidence', () => {
    const attrs = buildJournalAttributions([entry('zed', 4), entry('zed', 12)], WAKE, 'tank')
    expect(attrs[0]?.confidence).toBe('low')
  })

  test('detail carries the representative log line nearest the wake', () => {
    const attrs = buildJournalAttributions(
      [
        entry('smartd', -30, { message: 'far' }),
        entry('smartd', -2, { message: 'Device: /dev/sda, opened' }),
      ],
      WAKE,
      'tank',
    )
    expect(attrs[0]?.detail).toBe('smartd.service · Device: /dev/sda, opened')
  })

  test('falls back to unit (without .service) when comm is empty', () => {
    const e: JournalEntry = {
      at: new Date((WAKE_UNIX - 5) * 1000).toISOString(),
      unit: 'zfs-zed.service',
      comm: '',
      pid: 0,
      message: 'scrub',
    }
    const attrs = buildJournalAttributions([e], WAKE, 'tank')
    expect(attrs[0]?.process_name).toBe('zfs-zed')
  })
})
