import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import { api } from '../api'
import { useStore, selectDrives } from '../store'
import {
  bucketizeStates,
  aggregatePool,
  timeToSegment,
  applyCoverage,
  clampToInterval,
} from '../lib/bucketize'
import { type PowerState, WINDOW_SECONDS } from '../lib/powerStates'
import type { PoolGroup, DriveSeries, WakeDot } from '../components/drivestate/types'

const UNPOOLED = 'Unpooled'

interface Result {
  pools: PoolGroup[]
  loading: boolean
  error: string | null
  // The [windowStart, now] span (unix seconds) the series were bucketized over.
  // The Timeline event log uses these to stamp each segment with a wall-clock time.
  windowStart: number
  now: number
}

export function useDriveSeries(): Result {
  const drives = useStore(useShallow(selectDrives))
  const [pools, setPools] = useState<PoolGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [bounds, setBounds] = useState(() => {
    const now = Math.floor(Date.now() / 1000)
    return { windowStart: now - WINDOW_SECONDS, now }
  })

  const driveKey = drives.map((d) => d.id).join(',')

  useEffect(() => {
    if (drives.length === 0) {
      setPools([])
      setLoading(false)
      return
    }

    let active = true
    setLoading(true)
    const now = Math.floor(Date.now() / 1000)
    const windowStart = now - WINDOW_SECONDS
    const from = windowStart - 3600
    setBounds({ windowStart, now })

    Promise.all([
      Promise.all(
        drives.map((d) => api.getDiskStates(d.id, { from, limit: 2000 }).catch(() => [])),
      ),
      api.getEvents({ limit: 1000 }).catch(() => []),
      api.getCoverage({ from: windowStart, to: now }).catch(() => []),
      api.getMemberships({ from: windowStart, to: now }).catch(() => []),
      api.getActivity({ from: windowStart, to: now }).catch(() => []),
    ])
      .then(([statesPerDrive, events, coverage, memberships, activity]) => {
        if (!active) return

        // Continuous IO attribution sessions, grouped by pool (#84). Empty unless
        // the feature is enabled; pool-grained so every drive in a pool shares it.
        const activityByPool = new Map<string, typeof activity>()
        for (const s of activity) {
          const list = activityByPool.get(s.pool) ?? []
          list.push(s)
          activityByPool.set(s.pool, list)
        }

        // Bucketize each drive, then carve out daemon downtime as 'nodata' gaps.
        const seriesByDrive = new Map<number, PowerState[]>()
        drives.forEach((d, i) => {
          const raw = bucketizeStates(statesPerDrive[i], windowStart, now)
          seriesByDrive.set(d.id, applyCoverage(raw, coverage, windowStart, now))
        })

        // Attribute each drive's segments to the pool it was actually in at that time.
        const membersByDisk = new Map<number, typeof memberships>()
        for (const m of memberships) {
          const list = membersByDisk.get(m.disk_id) ?? []
          list.push(m)
          membersByDisk.set(m.disk_id, list)
        }

        // Bucket wake events by disk so each drive's history carries its own
        // attribution for the Timeline event log. A pool wake is shared across all
        // the member drives that woke for it (#23).
        const eventsByDisk = new Map<number, typeof events>()
        for (const ev of events) {
          for (const d of ev.disks) {
            const list = eventsByDisk.get(d.disk_id) ?? []
            list.push(ev)
            eventsByDisk.set(d.disk_id, list)
          }
        }

        const groups = new Map<string, DriveSeries[]>()
        const pushDrive = (name: string, d: (typeof drives)[number], series: PowerState[]) => {
          const list = groups.get(name) ?? []
          list.push({
            id: d.id,
            device: d.device,
            label: d.label,
            model: d.model,
            series,
            current: series[series.length - 1] ?? 'nodata',
            wakeEvents: eventsByDisk.get(d.id) ?? [],
          })
          groups.set(name, list)
        }

        for (const d of drives) {
          const full = seriesByDrive.get(d.id)!
          const mems = membersByDisk.get(d.id) ?? []
          if (mems.length === 0) {
            // Edge case: no membership rows — fall back to the drive's current pool.
            pushDrive(d.pool ?? UNPOOLED, d, full)
            continue
          }
          for (const m of mems) {
            const left = m.left_at ?? now
            const clamped = clampToInterval(full, m.joined_at, left, windowStart, now)
            pushDrive(m.pool ?? UNPOOLED, d, clamped)
          }
        }

        const dotsByPool = new Map<string, WakeDot[]>()
        for (const ev of events) {
          const seg = timeToSegment(ev.woken_at, windowStart, now)
          if (seg === null) continue
          const name = ev.pool ?? UNPOOLED
          const list = dotsByPool.get(name) ?? []
          list.push({
            eventId: ev.id,
            segment: seg,
            process: ev.waker_process,
            source: ev.attribution_source,
          })
          dotsByPool.set(name, list)
        }

        const result: PoolGroup[] = [...groups.entries()]
          .map(([name, ds]) => ({
            name,
            drives: ds,
            aggSeries: applyCoverage(
              aggregatePool(ds.map((d) => d.series)),
              coverage,
              windowStart,
              now,
            ),
            wakeDots: dotsByPool.get(name) ?? [],
            activity: activityByPool.get(name) ?? [],
          }))
          .sort((a, b) => a.name.localeCompare(b.name))

        setPools(result)
        setError(null)
        setLoading(false)
      })
      .catch((e) => {
        if (active) {
          setError(String(e))
          setLoading(false)
        }
      })

    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driveKey])

  return { pools, loading, error, windowStart: bounds.windowStart, now: bounds.now }
}
