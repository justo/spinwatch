import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import { api } from '../api'
import { useStore, selectDrives } from '../store'
import { bucketizeStates, aggregatePool, timeToSegment } from '../lib/bucketize'
import { type PowerState, WINDOW_SECONDS } from '../lib/powerStates'
import type { PoolGroup, DriveSeries, WakeDot } from '../components/drivestate/types'

const UNPOOLED = 'Unpooled'

interface Result {
  pools: PoolGroup[]
  loading: boolean
  error: string | null
}

export function useDriveSeries(): Result {
  const drives = useStore(useShallow(selectDrives))
  const [pools, setPools] = useState<PoolGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const driveKey = drives.map(d => d.id).join(',')

  useEffect(() => {
    if (drives.length === 0) { setPools([]); setLoading(false); return }

    let active = true
    setLoading(true)
    const now = Math.floor(Date.now() / 1000)
    const windowStart = now - WINDOW_SECONDS
    const from = windowStart - 3600

    Promise.all([
      Promise.all(drives.map(d => api.getDiskStates(d.id, { from, limit: 2000 }).catch(() => []))),
      api.getEvents({ limit: 1000 }).catch(() => []),
    ]).then(([statesPerDrive, events]) => {
      if (!active) return

      const seriesByDrive = new Map<number, PowerState[]>()
      drives.forEach((d, i) => {
        seriesByDrive.set(d.id, bucketizeStates(statesPerDrive[i], windowStart, now))
      })

      const groups = new Map<string, DriveSeries[]>()
      for (const d of drives) {
        const name = d.pool ?? UNPOOLED
        const series = seriesByDrive.get(d.id)!
        const list = groups.get(name) ?? []
        list.push({
          id: d.id,
          device: d.device,
          label: d.label,
          model: d.model,
          series,
          current: series[series.length - 1] ?? 'nodata',
        })
        groups.set(name, list)
      }

      const dotsByPool = new Map<string, WakeDot[]>()
      for (const ev of events) {
        const seg = timeToSegment(ev.woken_at, windowStart, now)
        if (seg === null) continue
        const name = ev.pool ?? UNPOOLED
        const list = dotsByPool.get(name) ?? []
        list.push({ eventId: ev.id, segment: seg, process: ev.waker_process })
        dotsByPool.set(name, list)
      }

      const result: PoolGroup[] = [...groups.entries()]
        .map(([name, ds]) => ({
          name,
          drives: ds,
          aggSeries: aggregatePool(ds.map(d => d.series)),
          wakeDots: dotsByPool.get(name) ?? [],
        }))
        .sort((a, b) => a.name.localeCompare(b.name))

      setPools(result)
      setError(null)
      setLoading(false)
    }).catch(e => {
      if (active) { setError(String(e)); setLoading(false) }
    })

    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driveKey])

  return { pools, loading, error }
}
