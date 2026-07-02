import { useMemo, useRef, useState } from 'react'
import type { PowerState } from '../../lib/powerStates'
import { SEGMENTS } from '../../lib/powerStates'
import { usePalette, useHover } from './context'

const NODATA_HATCH = [
  'repeating-linear-gradient(45deg, rgba(42,58,96,0.55) 0, rgba(42,58,96,0.55) 1px, transparent 1px, transparent 3px)',
  '#0C1426',
].join(', ')

interface Run {
  state: PowerState
  start: number
  len: number
}

function encode(series: PowerState[]): Run[] {
  const runs: Run[] = []
  if (series.length === 0) return runs
  let cur = series[0]
  let start = 0
  for (let i = 1; i <= series.length; i++) {
    if (i === series.length || series[i] !== cur) {
      runs.push({ state: cur, start, len: i - start })
      if (i < series.length) {
        cur = series[i]
        start = i
      }
    }
  }
  return runs
}

interface TimelineBarProps {
  series: PowerState[]
  height?: number
  showHover?: boolean
  bordered?: boolean
}

export function TimelineBar({
  series,
  height = 14,
  showHover = true,
  bordered = true,
}: TimelineBarProps) {
  const palette = usePalette()
  const { hoverIdx, setHoverIdx } = useHover()
  const [localHover, setLocalHover] = useState(false)
  const trackRef = useRef<HTMLDivElement>(null)

  const runs = useMemo(() => encode(series), [series])

  const handleMove = (e: React.MouseEvent) => {
    if (!showHover || !trackRef.current) return
    const rect = trackRef.current.getBoundingClientRect()
    const idx = Math.floor(((e.clientX - rect.left) / rect.width) * series.length)
    setHoverIdx(Math.max(0, Math.min(idx, series.length - 1)))
    if (!localHover) setLocalHover(true)
  }

  const hover = hoverIdx
  const hoursAgo = hover !== null ? ((series.length - hover) / series.length) * 24 : 0
  const hoverTime =
    hover === null
      ? null
      : hover === series.length - 1
        ? 'now'
        : `−${Math.floor(hoursAgo)}h ${Math.round((hoursAgo % 1) * 60)}m`

  return (
    <div
      ref={trackRef}
      className="ds-bar"
      style={{ height, gap: bordered ? 1 : 0, cursor: showHover ? 'crosshair' : 'default' }}
      onMouseMove={handleMove}
      onMouseLeave={() => {
        setHoverIdx(null)
        setLocalHover(false)
      }}
    >
      {runs.map((r, i) => (
        <div
          key={i}
          style={{
            flex: r.len,
            minWidth: r.len > 1 ? undefined : 1,
            background: r.state === 'nodata' ? NODATA_HATCH : palette[r.state].color,
          }}
        />
      ))}
      {hover !== null && (
        <div className="ds-bar__crosshair" style={{ left: `${(hover / series.length) * 100}%` }} />
      )}
      {hover !== null && localHover && (
        <div
          className="ds-bar__tip"
          style={{ left: `${(hover / series.length) * 100}%`, bottom: height + 4 }}
        >
          {palette[series[hover]].label} · {hoverTime}
        </div>
      )}
    </div>
  )
}

export { SEGMENTS }
