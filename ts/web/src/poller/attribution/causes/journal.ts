// Journal cause classifier.
//
// Turns the probe's host-daemon journal entries into wake attributions. Some
// wakes never touch a watched mountpoint as a userspace file op — SMART polling
// (smartd), TrueNAS middleware disk polling (middlewared), ZFS event daemon
// notices (zed), SMB browsing (smbd) — yet they spin a parked drive up. journald
// is where those leave a trace.
//
// This evidence is circumstantial (a log line near the wake, not proof the
// daemon touched the disk), so a pre-wake entry is classified 'medium', never
// 'high'. The #51 provenance stages refine cross-source ranking; until then a
// journal cause becomes a wake's primary only when no stronger file/zfs/txg
// cause precedes it.
//
// Sibling of ./zfs and ./txg — a non-file cause is a file here plus a call in
// the poll loop, with no change to the file-event pipeline.

import type { JournalEntry } from '../../probe-client'
import type { WakeAttribution } from '../../../db'

// buildJournalAttributions collapses entries by daemon into one attribution
// each, spanning that daemon's first..last log time in the window. A daemon seen
// before the wake is a candidate cause (medium); one seen only after is a likely
// responder to the spin-up (low).
export function buildJournalAttributions(
  entries: JournalEntry[],
  wakeAt: Date,
  pool: string | null,
): WakeAttribution[] {
  if (entries.length === 0) return []
  const wakeUnix = Math.floor(wakeAt.getTime() / 1000)

  type Agg = { firstUnix: number; lastUnix: number; pid: number | null; seenBeforeWake: boolean }
  const byDaemon = new Map<string, Agg>()

  for (const e of entries) {
    const name = daemonName(e)
    const ts = Math.floor(new Date(e.at).getTime() / 1000)
    const g = byDaemon.get(name)
    if (g) {
      if (ts < g.firstUnix) g.firstUnix = ts
      if (ts > g.lastUnix)  g.lastUnix  = ts
      if (ts <= wakeUnix)   g.seenBeforeWake = true
      if (g.pid === null && e.pid) g.pid = e.pid
    } else {
      byDaemon.set(name, { firstUnix: ts, lastUnix: ts, pid: e.pid || null, seenBeforeWake: ts <= wakeUnix })
    }
  }

  const attrs: WakeAttribution[] = []
  for (const [name, g] of byDaemon) {
    attrs.push({
      process_name:   name,
      pid:            g.pid,
      container_id:   null,
      container_name: null,
      pool,
      source:         'journal',
      read_count:     0,
      write_count:    0,
      first_event_at: g.firstUnix,
      last_event_at:  g.lastUnix,
      confidence:     g.seenBeforeWake ? 'medium' : 'low',
    })
  }
  return attrs
}

// daemonName labels the attribution by the most human-meaningful identifier the
// entry carries: the process comm, else the systemd unit without its .service
// suffix.
function daemonName(e: JournalEntry): string {
  if (e.comm) return e.comm
  if (e.unit) return e.unit.replace(/\.service$/, '')
  return 'unknown'
}
