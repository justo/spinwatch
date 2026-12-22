import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { UNKNOWN_STATE, vdevSeverity } from '@spinwatch/shared';
import type { TimelinePowerState, VdevSeverity } from '@spinwatch/shared';
import { useStore, selectSeries, type RootState } from '../../store';
import { useTrackConfig } from './TrackConfigContext';
import { makeScale, overscanWindow, type TimeScale, type TimeWindow } from './lib/timeWindow';
import { EMPTY_SERIES, stateAt, windowStats } from './lib/stateSeries';
import { countWakes } from './lib/wakes';
import { TIMELINE_TRACKS } from './tracks/registry';
import type { TrackDefinition, TrackSelectCtx } from './tracks/TrackDefinition';
import { TimelinePanelHeader } from './TimelinePanelHeader';
import { TimelineToolbar } from './TimelineToolbar';
import { TimelineRangeStrip } from './TimelineRangeStrip';
import { EmptyState } from './EmptyState';
import { CrosshairOverlay } from './CrosshairOverlay';
import { LABEL_W } from './Labeled';
import { ProcessHoverProvider } from './ProcessHoverContext';
import { createGroupController, useGroupController } from './TimelineGroupProvider';
import { pickTrackByOffset, type TrackBox } from './lib/trackHit';
import { useTimeScale } from './hooks/useTimeScale';
import { useDevicePixelRatio } from './hooks/useDevicePixelRatio';
import { useResizeWidth } from './hooks/useResizeWidth';
import { usePanelVisible } from './hooks/usePanelVisible';
import { useTimelineGestures } from './hooks/useTimelineGestures';
import { useGroupWindow } from './hooks/useGroupWindow';
import './timeline.css';

export interface DriveTimelinePanelProps {
	diskId: number;
	serial: string;
	dev: string;
	pool: string;
	model?: string | null;
	size?: string | null;
	/** ZFS vdev state for this drive, e.g. FAULTED (#209). Absent = no reading. */
	vdevState?: string | null;
	/** zpool's free-text reason, e.g. "too many errors". */
	vdevNote?: string | null;
	/** zpool's error counters, shown in the state pill's tooltip. */
	vdevRead?: number | null;
	vdevWrite?: number | null;
	vdevCksum?: number | null;
	/** Shared view-state key; panels in the same group mirror zoom/scroll/hover. */
	group: string;
	now: number; // epoch ms
	/** Initial preset when the group view has not been seeded yet. */
	activePreset?: string | null;
}

function useTrackData(def: TrackDefinition, ctx: TrackSelectCtx) {
	const select = useCallback((s: RootState) => def.select(s, ctx), [def, ctx]);
	return useStore(select);
}

const trackHeight = (def: TrackDefinition, data: unknown): number =>
	typeof def.height === 'function' ? def.height(data) : def.height;

// The gesture surface wraps the content column (not the labels), so it can sit at
// the track's left edge for correct cursor math while still being an ancestor of
// every track element — track-element hover/click bubble up to it and coexist with
// pan/zoom (design §2.3). Labels live in a parallel gutter column that mirrors each
// track's height so the two columns stay row-aligned.
function TrackLabel({ def, ctx }: { def: TrackDefinition; ctx: TrackSelectCtx }) {
	const data = useTrackData(def, ctx);
	return (
		<div
			style={{
				height: trackHeight(def, data),
				paddingTop: 2,
				fontFamily: 'var(--font-mono)',
				fontSize: 8,
				letterSpacing: '0.1em',
				color: 'var(--fg-3)',
				textTransform: 'uppercase',
			}}
		>
			{def.label}
		</div>
	);
}

// One content cell: subscribes narrowly to its slice, paints at the shared scale
// inside a clipped layer that reads `--dtp-pan` so a drag slides every track with a
// single compositor transform (no re-render) until the window commits on release.
function TrackContentRow({
	def,
	ctx,
	severity,
	scale,
	window,
	now,
	group,
	offsetPx,
}: {
	def: TrackDefinition;
	ctx: TrackSelectCtx;
	severity: VdevSeverity;
	scale: TimeScale;
	window: TimeWindow;
	now: number;
	group: string;
	offsetPx: number;
}) {
	const data = useTrackData(def, ctx);
	const height = trackHeight(def, data);
	const Component = def.Component;
	// `data-track-id` lets the panel resolve cursor-Y → track for `hoverOrigin`
	// (this row's offsetTop/Height is its y-band in the scroll layer).
	return (
		<div data-track-id={def.id} style={{ height, overflow: 'hidden', position: 'relative' }}>
			<div
				style={{
					height,
					// The layer is wider than the viewport and sits shifted left by the
					// overscan margin, so a drag slides pre-rendered content into view
					// instead of exposing blank track behind it.
					transform: `translateX(calc(var(--dtp-pan, 0px) - ${offsetPx}px))`,
					willChange: 'transform',
				}}
			>
				<Component
					data={data}
					scale={scale}
					window={window}
					now={now}
					panelId={ctx.serial}
					trackId={def.id}
					group={group}
					severity={severity}
				/>
			</div>
		</div>
	);
}

// The panel: header + toolbar + range strip + a registry-driven track stack that
// all share one [window]→pixel scale. The window lives in the group's shared view
// state, so wheel-zoom, drag-pan, presets and the crosshair all round-trip through
// `setView`. Subscribes to the window edges as primitives (not the whole view) so
// hover updates re-render only the crosshair.
export function DriveTimelinePanel({
	diskId,
	serial,
	dev,
	pool,
	model = null,
	size = null,
	vdevState = null,
	vdevNote = null,
	vdevRead = null,
	vdevWrite = null,
	vdevCksum = null,
	group,
	now,
	activePreset = '24h',
}: DriveTimelinePanelProps) {
	// How loudly this drive's ZFS state should read. Derived once and threaded
	// to the header and every track, so the panel speaks with one voice (#209).
	const severity = vdevSeverity(vdevState);
	const series = useStore(selectSeries(serial)) ?? EMPTY_SERIES;
	const { tracks, setTrackConfig } = useTrackConfig();
	const setView = useStore(s => s.setView);
	const { window, preset, follow, onPreset, onJumpNow, onToggleFollow, onPan, onZoom } = useGroupWindow(
		group,
		activePreset,
		now,
	);

	const isEmpty = series.n === 0;

	const [stackRef, stackWidth] = useResizeWidth<HTMLDivElement>();
	// Virtualization boundary: an off-screen panel collapses to a fixed-height
	// placeholder so cost scales with visible panels, not total (design §1.4).
	const wrapRef = useRef<HTMLDivElement>(null);
	const visible = usePanelVisible(wrapRef);
	// State-backed (not a ref) so the placeholder height is read at render time
	// without tripping react-hooks/refs. setState bails out when the measured
	// height is unchanged, so the per-render layout effect can't loop.
	const [placeholderH, setPlaceholderH] = useState(0);
	useLayoutEffect(() => {
		if (visible && wrapRef.current) setPlaceholderH(wrapRef.current.offsetHeight);
	}, [visible]);

	// The scroll layer that carries --dtp-pan during a drag. State-backed so it
	// registers/unregisters with the group controller as it mounts (it is absent in
	// the empty-state branch on first paint).
	const [layerEl, setLayerEl] = useState<HTMLDivElement | null>(null);
	// State-backed so the native-listener hooks re-attach when the surface mounts
	// (it is absent in the empty-state branch on first paint).
	const [surface, setSurface] = useState<HTMLDivElement | null>(null);

	// Per-group drag controller (or a private fallback when no provider): a drag on
	// any grouped panel slides every registered layer in lockstep (design §1.6/§1.8).
	const fallbackController = useMemo(() => createGroupController(), []);
	const controller = useGroupController(fallbackController);
	useEffect(() => {
		if (!layerEl) return;
		return controller.registerLayer(layerEl);
	}, [controller, layerEl]);

	const trackWidth = Math.max(1, stackWidth - LABEL_W);
	// Tracks paint across an overscanned window (wider than the viewport) so an
	// in-flight drag slides real content in rather than dragging blank track into
	// view — the "holes in the recording" a pan used to open at its trailing edge.
	const dpr = useDevicePixelRatio();
	const { scale, offsetPx } = useTimeScale(window, trackWidth, dpr);
	const paintWindow = useMemo(() => overscanWindow(window, offsetPx / trackWidth), [window, offsetPx, trackWidth]);
	const ctx = useMemo<TrackSelectCtx>(() => ({ serial, pool }), [serial, pool]);
	const stats = useMemo(() => windowStats(series, window, now), [series, window, now]);
	const held = useStore(s => s.wakes);
	const wakes = useMemo(() => countWakes(held, window, w => w.disk_ids.includes(diskId)), [held, window, diskId]);
	const currentState: TimelinePowerState = stateAt(series, now, now) ?? UNKNOWN_STATE;

	// Drag feedback goes through the controller so every grouped panel slides, not
	// just this one; the controller fans the offset out to all registered layers.
	//
	// A claimed drag slides the bands under a stationary cursor, but the crosshair
	// reads the *committed* window — so mid-drag its readout is off by the pan
	// offset and the segment highlight it drives lands on the wrong band. You are
	// panning, not inspecting: drop the crosshair for the duration and let the first
	// move after release re-establish it.
	const dragging = useRef(false);
	const setPan = useCallback(
		(dx: number) => {
			controller.setDragOffset(dx);
			const was = dragging.current;
			dragging.current = dx !== 0;
			if (dragging.current && !was) setView(group, { hoverTime: null, hoverOrigin: null });
		},
		[controller, group, setView],
	);

	// rAF-coalesced crosshair: one setView per frame, regardless of mousemove rate.
	const hoverFrame = useRef(0);
	const hoverX = useRef(0);
	const hoverY = useRef(0);
	const onMove = useCallback(
		(e: React.PointerEvent) => {
			// A touch has no hover: driving the crosshair from it leaves a phantom line
			// parked wherever the finger last was, on every panel in the group.
			if (e.pointerType === 'touch') return;
			if (dragging.current) return;
			const rect = surface?.getBoundingClientRect();
			if (!rect) return;
			hoverX.current = e.clientX - rect.left;
			hoverY.current = e.clientY - rect.top;
			if (hoverFrame.current) return;
			hoverFrame.current = requestAnimationFrame(() => {
				hoverFrame.current = 0;
				// cursor-Y → which stacked track the cursor is physically over, so secondary
				// tracks/panels can tell themselves apart from the one being pointed at.
				const rows = layerEl?.children as ArrayLike<TrackBox> | undefined;
				const track = (rows && pickTrackByOffset(rows, hoverY.current)) ?? 'power';
				setView(group, {
					hoverTime: makeScale(window, trackWidth).timeAt(hoverX.current),
					hoverOrigin: { panel: serial, track },
				});
			});
		},
		[group, serial, window, trackWidth, setView, surface, layerEl],
	);
	const onLeave = useCallback(() => {
		if (hoverFrame.current) cancelAnimationFrame(hoverFrame.current);
		hoverFrame.current = 0;
		setView(group, { hoverTime: null, hoverOrigin: null });
	}, [group, setView]);

	const onToggle = useCallback(
		(_key: 'process') => {
			setTrackConfig({ showProcessEvents: !tracks.showProcessEvents });
		},
		[setTrackConfig, tracks.showProcessEvents],
	);

	// Every gesture on the surface — drag-pan, pinch-zoom, wheel, dblclick, keys.
	// Declared after onJumpNow so Home can re-anchor on the live edge.
	useTimelineGestures(surface, {
		window,
		width: trackWidth,
		onDragMove: setPan,
		onPan,
		onZoom,
		onJumpNow,
		// Beyond the pre-rendered overscan margin the drag re-anchors instead of
		// sliding blank track into view.
		maxPanPx: offsetPx,
	});

	const visibleTracks = TIMELINE_TRACKS.filter(
		def => def.alwaysVisible || (def.toggleKey ? tracks[def.toggleKey] : true),
	);

	// Off-screen: render a same-height placeholder so the page keeps its scroll
	// geometry while the panel's tracks (and their subscriptions) stay unmounted.
	if (!visible) {
		return <div ref={wrapRef} aria-hidden style={{ height: placeholderH || 240 }} />;
	}

	return (
		<div
			ref={wrapRef}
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
				wakes={wakes}
				vdevState={vdevState}
				vdevNote={vdevNote}
				vdevRead={vdevRead}
				vdevWrite={vdevWrite}
				vdevCksum={vdevCksum}
			/>
			<TimelineToolbar
				showProcess={tracks.showProcessEvents}
				activePreset={preset}
				onToggle={onToggle}
				onPreset={onPreset}
			/>
			<TimelineRangeStrip window={window} now={now} follow={follow} onToggleFollow={onToggleFollow} />

			<ProcessHoverProvider>
				<div ref={stackRef} style={{ padding: '12px 14px 10px', position: 'relative' }}>
					{isEmpty ? (
						<EmptyState window={window} width={trackWidth} now={now} />
					) : (
						<div style={{ display: 'flex', alignItems: 'flex-start' }}>
							<div
								className="dtp-tracklabels"
								style={{ width: LABEL_W, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 6 }}
							>
								{visibleTracks.map(def => (
									<TrackLabel key={def.id} def={def} ctx={ctx} />
								))}
							</div>
							<div
								ref={setSurface}
								className="dtp-surface"
								// Focusable so the timeline is reachable and drivable without a
								// pointer: ← → pan, + − zoom, Home re-anchors on the live edge.
								tabIndex={0}
								role="group"
								aria-label={`${dev} activity timeline. Arrow keys pan, plus and minus zoom`}
								onPointerMove={onMove}
								onPointerLeave={onLeave}
								onPointerCancel={onLeave}
								style={{ flex: 1, minWidth: 0 }}
							>
								<div
									ref={setLayerEl}
									data-testid="scroll-layer"
									style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
								>
									{visibleTracks.map(def => (
										<TrackContentRow
											key={def.id}
											def={def}
											ctx={ctx}
											scale={scale}
											window={paintWindow}
											now={now}
											group={group}
											offsetPx={offsetPx}
											severity={severity}
										/>
									))}
								</div>
								<CrosshairOverlay group={group} window={window} width={trackWidth} series={series} now={now} />
							</div>
						</div>
					)}
				</div>
			</ProcessHoverProvider>
		</div>
	);
}
