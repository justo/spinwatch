import { describe, test, expect } from 'bun:test'
import { buildTxgAttributions } from './txg'
import type { TxgSample } from '../../probe-client'

const WAKE = new Date('2026-06-09T12:00:00Z')
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000)

function sample(txg: number, offsetSec: number, ndirty = 131072): TxgSample {
  return {
    pool: 'tank',
    txg,
    ndirty,
    nwritten: ndirty * 2,
    at: new Date((WAKE_UNIX + offsetSec) * 1000).toISOString(),
  }
}

describe('buildTxgAttributions', () => {
  test('empty input → empty output', () => {
    expect(buildTxgAttributions([], WAKE, 'tank')).toEqual([])
  })

  test('collapses window txgs into one attribution, tagged source=txg', () => {
    const attrs = buildTxgAttributions(
      [sample(100, -20), sample(101, -10), sample(102, -2)],
      WAKE,
      'tank',
    )

    expect(attrs).toEqual([
      {
        process_name: 'ZFS txg sync',
        pid: null,
        container_id: null,
        container_name: null,
        pool: 'tank',
        source: 'txg',
        read_count: 0,
        write_count: 0,
        first_event_at: WAKE_UNIX - 20,
        last_event_at: WAKE_UNIX - 2,
        confidence: 'high', // a dirty flush observed before the wake
        detail: 'txg 102 · 768 KiB flushed (3 syncs)',
      },
    ])
  })

  test('txg seen only after the wake is low confidence', () => {
    const attrs = buildTxgAttributions([sample(200, 5), sample(201, 20)], WAKE, 'tank')
    expect(attrs[0]?.confidence).toBe('low')
  })

  test('detail omits the sync count for a single txg', () => {
    const attrs = buildTxgAttributions([sample(300, -5, 1024)], WAKE, 'tank')
    expect(attrs[0]?.detail).toBe('txg 300 · 2.0 KiB flushed')
  })
})
