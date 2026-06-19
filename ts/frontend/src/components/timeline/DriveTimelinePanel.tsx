import { useCallback, useMemo } from 'react'
import { UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelinePowerState } from '@spinwatch/shared'
import { useStore, selectHistory, selectTracks, type RootState } from '../../store'
import { makeScale, type TimeScale, type TimeWindow } from './lib/timeWindow'
import { windowStats } from './tracks/powerStatePalette'
import { TIMELINE_TRACKS } from './tracks/registry'
import type { TrackDefinition, TrackSelectCtx } from './tracks/TrackDefinition'
import { TimelinePanelHeader } from './TimelinePanelHeader'
import { TimelineToolbar } from './TimelineToolbar'
import { TimelineRangeStrip } from './TimelineRangeStrip'
import { EmptyState } from './EmptyState'
import { Labeled, LABEL_W } from './Labeled'
import { useResizeWidth } from './hooks/useResizeWidth'
import './timeline.css'

export interface DriveTimelinePanelProps {
  serial: string
  dev: string
  pool: string
  model?: string | null
  size?: string | null
  window: TimeWindow // fixed for Phase 1; pan/zoom commit here in Phase 2
  now: number // epoch ms
  activePreset?: string | null
}

// One track row: subscribes narrowly to its own slice via the definition's select,
// then paints at the shared scale. Kept a component (not a loop body) so the
// per-track store subscription is a normal single hook call.
function TrackRow({
  def,
  ctx,
  scale,
  window,
  now,
}: {
  def: TrackDefinition
  ctx: TrackSelectCtx
  scale: TimeScale
  window: TimeWindow
  now: number
}) {
  const select = useCallback((s: RootState) => def.select(s, ctx), [def, ctx])
  const data = useStore(select)
  const height = typeof def.height === 'function' ? def.height(data) : def.height
  const Component = def.Component
  return (
    <Labeled label={def.label}>
      <div style={{ height }}>
        <Component data={data} scale={scale} window={window} now={now} panelId={ctx.serial} trackId={def.id} />
      </div>
    </Labeled>
  )
}

function currentStateAt(segments: { startedAt: number; endedAt: number | null; state: string }[], now: number): TimelinePowerState {
  for (const s of segments) {
    const end = s.endedAt ?? now + 1 // ongoing is inclusive of now
    if (now >= s.startedAt && now < end) return s.state
  }
  return UNKNOWN_STATE
}

// The panel: header + toolbar + range strip + a registry-driven track stack that
// all share one [window]→pixel scale. It owns layout, width measurement, and the
// empty-state branch; tracks only paint. Interaction (pan/zoom/hover) lands in
// Phase 2 — this phase renders a fixed window.
export function DriveTimelinePanel({
  serial,
  dev,
  pool,
  model = null,
  size = null,
  window,
  now,
  activePreset = null,
}: DriveTimelinePanelProps) {
  const history = useStore(selectHistory(serial))
  const tracks = useStore(selectTracks)
  const [stackRef, stackWidth] = useResizeWidth<HTMLDivElement>()

  const segments = history?.segments ?? []
  const isEmpty = segments.length === 0
  // Tracks paint to the right of the shared label gutter.
  const trackWidth = Math.max(1, stackWidth - LABEL_W)
  const scale = useMemo(() => makeScale(window, trackWidth), [window, trackWidth])
  const ctx = useMemo<TrackSelectCtx>(() => ({ serial, pool }), [serial, pool])
  const stats = useMemo(() => windowStats(segments, window, now), [segments, window, now])
  const currentState = useMemo(() => currentStateAt(segments, now), [segments, now])

  const visibleTracks = TIMELINE_TRACKS.filter(
    (def) => def.alwaysVisible || (def.toggleKey ? tracks[def.toggleKey] : true),
  )

  return (
    <div
      style={{
        background: 'var(--ink-1)',
        border: 'var(--border-1)',
        borderTop: `2px solid var(--accent-dim)`,
        borderRadius: 'var(--r-md)',
        overflow: 'hidden',
        fontFamily: 'var(--font-mono)',
      }}
    >
      <TimelinePanelHeader
        dev={dev}
        pool={pool}
        model={model}
        size={size}
        currentState={currentState}
        asleepPct={stats.asleepPct}
        wakes={stats.wakes}
      />
      <TimelineToolbar
        showSparkline={tracks.showSparkline}
        showProcess={tracks.showProcessEvents}
        activePreset={activePreset}
      />
      <TimelineRangeStrip start={window.start} end={window.end} now={now} />

      <div ref={stackRef} style={{ padding: '12px 14px 10px', position: 'relative' }}>
        {isEmpty ? (
          <EmptyState window={window} width={trackWidth} now={now} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {visibleTracks.map((def) => (
              <TrackRow key={def.id} def={def} ctx={ctx} scale={scale} window={window} now={now} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
