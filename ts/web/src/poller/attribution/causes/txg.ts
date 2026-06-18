// ZFS txg cause classifier.
//
// Turns the probe's committed-dirty txg samples into a wake attribution. A txg
// sync flushes pending writes to disk; when it lands after a drive has parked it
// spins the drive back up with no userspace file op behind it. The probe only
// records txgs that actually flushed dirty data, so a sample in the window means
// "a pending write flush woke it" rather than "an external poll woke it" (which
// the journal cause explains instead).
//
// Sibling of ./zfs — a non-file cause is a file here plus a call in the poll
// loop, with no change to the file-event pipeline.

import type { TxgSample } from '../../probe-client'
import type { WakeAttribution } from '../../../db'

// buildTxgAttributions collapses the window's dirty txg syncs into one
// attribution: they are the same cause (a write flush), differing only in how
// much each wrote. A sync seen before the wake is a strong cause (high); one
// seen only after likely committed writes issued after the spin-up (low).
export function buildTxgAttributions(
  samples: TxgSample[],
  wakeAt: Date,
  pool: string | null,
): WakeAttribution[] {
  if (samples.length === 0) return []
  const wakeUnix = Math.floor(wakeAt.getTime() / 1000)

  let firstUnix = Infinity
  let lastUnix = -Infinity
  let seenBeforeWake = false
  for (const s of samples) {
    const ts = Math.floor(new Date(s.at).getTime() / 1000)
    if (ts < firstUnix) firstUnix = ts
    if (ts > lastUnix)  lastUnix  = ts
    if (ts <= wakeUnix) seenBeforeWake = true
  }

  return [{
    process_name:   'ZFS txg sync',
    pid:            null,
    container_id:   null,
    container_name: null,
    pool,
    source:         'txg',
    read_count:     0,
    write_count:    0,
    first_event_at: firstUnix,
    last_event_at:  lastUnix,
    confidence:     seenBeforeWake ? 'high' : 'low',
  }]
}
