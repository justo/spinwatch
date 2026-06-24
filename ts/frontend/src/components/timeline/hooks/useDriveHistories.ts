import { useEffect } from 'react'
import type { Disk } from '../../../api'
import { useStore, selectView } from '../../../store'
import { presetWindow } from '../lib/timeWindow'

// Page-level loader for the timeline panels (#13). Given the drives on a page and
// the group whose shared view drives their window, it fans out one loadDriveHistory
// per drive whenever the committed window (or the drive set) changes. Loading lives
// here — not in the panel — so the panels stay pure reads of the store: previews and
// tests seed history fixtures directly without a refetch overwriting them.
//
// The history key is the drive serial (its device path as a fallback), matching how
// PoolTimelinePanel/DriveTimelinePanel read state.history[key].
export function useDriveHistories(drives: Disk[], group: string, now: number, activePreset = '24h'): void {
  const load = useStore((s) => s.loadDriveHistory)
  const vStart = useStore((s) => selectView(group)(s)?.start)
  const vEnd = useStore((s) => selectView(group)(s)?.end)

  const fallback = presetWindow(activePreset, now)
  const start = vStart ?? fallback.start
  const end = vEnd ?? fallback.end
  // Identity of "what to load": the drive set + the window edges. Joining to a
  // string keeps the effect from refiring on array identity churn alone.
  const fingerprint = drives.map((d) => `${d.id}:${d.serial ?? d.device}:${d.pool ?? 'Unknown'}`).join(',')

  useEffect(() => {
    for (const d of drives) load(d.id, d.serial ?? d.device, d.pool ?? 'Unknown', { start, end })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint, start, end, load])
}
