import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelinePowerState } from '@spinwatch/shared'
import { useStore, selectHistory, selectTracks, selectView, type RootState } from '../../store'
import { makeScale, presetWindow, type TimeScale, type TimeWindow } from './lib/timeWindow'
import { windowStats } from './tracks/powerStatePalette'
import { TIMELINE_TRACKS } from './tracks/registry'
import type { TrackDefinition, TrackSelectCtx } from './tracks/TrackDefinition'
import { TimelinePanelHeader } from './TimelinePanelHeader'
import { TimelineToolbar } from './TimelineToolbar'
import { TimelineRangeStrip } from './TimelineRangeStrip'
import { EmptyState } from './EmptyState'
import { CrosshairOverlay } from './CrosshairOverlay'
import { Labeled, LABEL_W } from './Labeled'
import { useResizeWidth } from './hooks/useResizeWidth'
import { useWheelZoom } from './hooks/useWheelZoom'
import { useDragPan } from './hooks/useDragPan'
import './timeline.css'

export interface DriveTimelinePanelProps {
  serial: string
  dev: string
  pool: string
  model?: string | null
  size?: string | null
  /** Shared view-state key; panels in the same group mirror zoom/scroll/hover. */
  group: string
  now: number // epoch ms
  /** Initial preset when the group view has not been seeded yet. */
  activePreset?: string | null
}

// One track row: subscribes narrowly to its own slice via the definition's select,
// then paints at the shared scale inside a clipped scroll layer. The layer reads
// the panel's `--dtp-pan` variable so a drag slides every track together with a
// single compositor transform (no re-render) until the window commits on release.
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
      <div style={{ height, overflow: 'hidden', position: 'relative' }}>
        <div style={{ height, transform: 'translateX(var(--dtp-pan, 0px))', willChange: 'transform' }}>
          <Component data={data} scale={scale} window={window} now={now} panelId={ctx.serial} trackId={def.id} />
        </div>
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
// all share one [window]→pixel scale. The window lives in the group's shared view
// state, so wheel-zoom, drag-pan, presets and the crosshair all round-trip through
// `setView`. Subscribes to the window edges as primitives (not the whole view) so
// hover updates re-render only the crosshair.
export function DriveTimelinePanel({
  serial,
  dev,
  pool,
  model = null,
  size = null,
  group,
  now,
  activePreset = '24h',
}: DriveTimelinePanelProps) {
  const history = useStore(selectHistory(serial))
  const tracks = useStore(selectTracks)
  const setView = useStore((s) => s.setView)
  const setTrackConfig = useStore((s) => s.setTrackConfig)
  // Primitive subscriptions: hover (hoverTime) must not re-render the stack.
  const vStart = useStore((s) => selectView(group)(s)?.start)
  const vEnd = useStore((s) => selectView(group)(s)?.end)
  const preset = useStore((s) => selectView(group)(s)?.preset ?? activePreset)

  const segments = history?.segments ?? []
  const isEmpty = segments.length === 0

  // Window comes from the shared view; before it is seeded, fall back to the
  // initial preset so the first paint is correct.
  const window = useMemo<TimeWindow>(
    () => (vStart != null && vEnd != null ? { start: vStart, end: vEnd } : presetWindow(activePreset ?? '24h', now)),
    [vStart, vEnd, activePreset, now],
  )

  // Seed the shared view once, so other panels in the group and the interaction
  // commits have a window to patch.
  useEffect(() => {
    if (vStart == null || vEnd == null) {
      setView(group, { ...presetWindow(activePreset ?? '24h', now), preset: activePreset ?? '24h' })
    }
  }, [group, vStart, vEnd, activePreset, now, setView])

  const [stackRef, stackWidth] = useResizeWidth<HTMLDivElement>()
  const layerRef = useRef<HTMLDivElement>(null) // carries --dtp-pan during a drag
  // State-backed so the native-listener hooks re-attach when the surface mounts
  // (it is absent in the empty-state branch on first paint).
  const [surface, setSurface] = useState<HTMLDivElement | null>(null)

  const trackWidth = Math.max(1, stackWidth - LABEL_W)
  const scale = useMemo(() => makeScale(window, trackWidth), [window, trackWidth])
  const ctx = useMemo<TrackSelectCtx>(() => ({ serial, pool }), [serial, pool])
  const stats = useMemo(() => windowStats(segments, window, now), [segments, window, now])
  const currentState = useMemo(() => currentStateAt(segments, now), [segments, now])

  const setPan = useCallback((dx: number) => {
    layerRef.current?.style.setProperty('--dtp-pan', `${dx}px`)
  }, [])

  useWheelZoom(surface, {
    window,
    width: trackWidth,
    onZoom: (w) => setView(group, { ...w, preset: null }),
  })
  useDragPan(surface, {
    window,
    width: trackWidth,
    onDragMove: setPan,
    onPan: (w) => setView(group, { ...w, preset: null }),
  })

  // rAF-coalesced crosshair: one setView per frame, regardless of mousemove rate.
  const hoverFrame = useRef(0)
  const hoverX = useRef(0)
  const onMove = useCallback((e: React.MouseEvent) => {
    const rect = surface?.getBoundingClientRect()
    if (!rect) return
    hoverX.current = e.clientX - rect.left
    if (hoverFrame.current) return
    hoverFrame.current = requestAnimationFrame(() => {
      hoverFrame.current = 0
      setView(group, {
        hoverTime: makeScale(window, trackWidth).timeAt(hoverX.current),
        hoverOrigin: { panel: serial, track: 'power' },
      })
    })
  }, [group, serial, window, trackWidth, setView, surface])
  const onLeave = useCallback(() => {
    if (hoverFrame.current) cancelAnimationFrame(hoverFrame.current)
    hoverFrame.current = 0
    setView(group, { hoverTime: null, hoverOrigin: null })
  }, [group, setView])

  const onPreset = useCallback((key: string) => {
    setView(group, { ...presetWindow(key, now), preset: key })
  }, [group, now, setView])
  const onToggle = useCallback((key: 'sparkline' | 'process') => {
    setTrackConfig(key === 'sparkline' ? { showSparkline: !tracks.showSparkline } : { showProcessEvents: !tracks.showProcessEvents })
  }, [setTrackConfig, tracks.showSparkline, tracks.showProcessEvents])
  const onJumpNow = useCallback(() => {
    setView(group, { start: now - (window.end - window.start), end: now })
  }, [group, now, window.end, window.start, setView])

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
        activePreset={preset}
        onToggle={onToggle}
        onPreset={onPreset}
      />
      <TimelineRangeStrip start={window.start} end={window.end} now={now} onJumpNow={onJumpNow} />

      <div ref={stackRef} style={{ padding: '12px 14px 10px', position: 'relative' }}>
        {isEmpty ? (
          <EmptyState window={window} width={trackWidth} now={now} />
        ) : (
          <div ref={layerRef} style={{ position: 'relative' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {visibleTracks.map((def) => (
                <TrackRow key={def.id} def={def} ctx={ctx} scale={scale} window={window} now={now} />
              ))}
            </div>
            <div
              ref={setSurface}
              onMouseMove={onMove}
              onMouseLeave={onLeave}
              style={{ position: 'absolute', left: LABEL_W, top: 0, right: 0, bottom: 0, cursor: 'grab', touchAction: 'none' }}
            >
              <CrosshairOverlay group={group} window={window} width={trackWidth} />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
