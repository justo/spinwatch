import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { POWER_STATE_BY_KEY, UNKNOWN_STATE, vdevSeverity, vdevTooltip } from '@spinwatch/shared';
import type { TimelineProcessEvent, TimelinePowerState } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { useStore, selectView } from '../../store';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { makeScale, presetWindow, overscanWindow, type TimeWindow } from './lib/timeWindow';
import { fmtDateTime, fmtDur } from './lib/format';
import { aggregatePoolSegments, stateAt } from './lib/poolAggregate';
import { windowStats, paletteFor } from './tracks/powerStatePalette';
import { PowerStateTrack, POWER_TRACK_HEIGHT } from './tracks/PowerStateTrack';
import { ActivitySparklineTrack, SPARKLINE_HEIGHT } from './tracks/ActivitySparklineTrack';
import { ProcessActivityTrack, processTrackHeight } from './tracks/ProcessActivityTrack';
import { TimeAxisTrack, TIME_AXIS_HEIGHT } from './tracks/TimeAxisTrack';
import { CrosshairOverlay } from './CrosshairOverlay';
import { NowMarker } from './NowMarker';
import { ProcessHoverProvider } from './ProcessHoverContext';
import { ZoomDropdown } from './ZoomDropdown';
import { TrackTogglesMenu } from './TrackTogglesMenu';
import { createGroupController, useGroupController } from './TimelineGroupProvider';
import { pickTrackByOffset, type TrackBox } from './lib/trackHit';
import { useTimeScale } from './hooks/useTimeScale';
import { useDevicePixelRatio } from './hooks/useDevicePixelRatio';
import { useResizeWidth } from './hooks/useResizeWidth';
import { usePanelVisible } from './hooks/usePanelVisible';
import { useTimelineGestures } from './hooks/useTimelineGestures';
import './timeline.css';
import { SleepDriveButton } from './SleepDriveButton';

export interface PoolTimelinePanelProps {
	/**
	 * Section key — the `activityByPool` lookup and this panel's hover id. For a real
	 * pool that is its name; the Unknown bucket uses a sentinel that cannot be a ZFS
	 * pool name, so a pool genuinely called "Unknown" can never share its activity or
	 * its hover identity with the bucket.
	 */
	pool: string;
	/** Heading text. Defaults to `pool`. */
	label?: string;
	/** Member disks of this pool (already filtered by the page). */
	drives: Disk[];
	/** Optional vdev type label (e.g. "raidz2") shown as a chip; omitted if absent. */
	type?: string | null;
	/**
	 * The pool's own `state:` line from `zpool status` (#209) — not a rollup of
	 * the member drives. A pool rebuilding after a fault reads ONLINE at every
	 * leaf while the pool itself is DEGRADED, so a rollup would call it healthy
	 * at the one moment it provably is not.
	 */
	health?: string | null;
	/** zpool's `status:` paragraph explaining a non-ONLINE state. */
	statusText?: string | null;
	/** Shared view-state key; panels in the same group mirror zoom/scroll/hover. */
	group: string;
	now: number; // epoch ms
	activePreset?: string | null;
	defaultOpen?: boolean;
	/**
	 * False for the "Unknown" bucket — drives we monitor but can't associate with a
	 * pool. They are not one pool, so there is no pool-level anything to draw:
	 * folding unrelated disks into a single power band, or reporting one "asleep %"
	 * across them, would state a relationship that doesn't exist. The card keeps its
	 * per-disk rows, the shared window and every gesture; only the aggregate
	 * readings (power band, PROCESSES/ACTIVITY, header stats) drop out. Those tracks
	 * are pool-keyed at the source anyway — io_sessions are recorded per pool, so
	 * there is never data behind them here.
	 */
	isPool?: boolean;
}

// Stable empty references so narrow store selectors don't return a fresh array
// every render (which makes useStore re-render forever).
const EMPTY_ACTIVITY: TimelineProcessEvent[] = [];

// The history-store key for a drive. Serial is the canonical id; fall back to the
// device path for drives the probe couldn't read a serial from.
const driveKeyOf = (d: Disk): string => d.serial ?? d.device;

const stateLabel = (s: TimelinePowerState): string => (POWER_STATE_BY_KEY[s]?.label ?? s).toLowerCase();

// "status <state>" — the muted inline stat shared by the pool header and each
// drill-down disk row (matches the design's DiskStatus/StatePill).
function StatusStat({ state }: { state: TimelinePowerState }) {
	const color =
		state === UNKNOWN_STATE
			? 'var(--fg-3)'
			: state === 'active'
				? 'var(--warn)'
				: state === 'sleep'
					? '#9AADD0'
					: 'var(--fg-1)';
	return (
		<span style={{ fontSize: 10, color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>
			status <b style={{ color, fontWeight: 600, textTransform: 'lowercase' }}>{stateLabel(state)}</b>
		</span>
	);
}

function PoolCaret({ open }: { open: boolean }) {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 12 12"
			style={{
				transform: open ? 'rotate(90deg)' : 'none',
				transition: 'transform 150ms ease',
				flexShrink: 0,
				color: 'var(--fg-3)',
			}}
		>
			<path
				d="M4 2.5L8 6L4 9.5"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

// One track cell: paints at the shared scale inside a fixed-height, clipped band
// that reads `--dtp-pan` so a drag slides every track with one compositor
// transform. `data-track-id` lets the panel resolve cursor-Y → track for hover.
function TrackRow({
	id,
	height,
	offsetPx,
	children,
}: {
	id: string;
	height: number;
	offsetPx: number;
	children: React.ReactNode;
}) {
	return (
		<div data-track-id={id} style={{ height, overflow: 'hidden', position: 'relative' }}>
			<div
				style={{
					height,
					// Shifted left by the overscan margin so a drag slides pre-rendered
					// content in rather than exposing blank track at the trailing edge.
					transform: `translateX(calc(var(--dtp-pan, 0px) - ${offsetPx}px))`,
					willChange: 'transform',
				}}
			>
				{children}
			</div>
		</div>
	);
}

// A POOL rendered in the refined timeline style: aggregated PROCESSES · ACTIVITY ·
// POWER across the whole pool, with the panel header / range chrome. Clicking the
// header expands the panel into a thin POWER bar per member disk — the dashboard
// DriveStatePanel's pool→disk drill-down, built from the refined tracks. The window
// lives in the group's shared view, so zoom/scroll/hover mirror across every pool
// panel in the group.
export function PoolTimelinePanel({
	pool,
	label,
	drives,
	type = null,
	health = null,
	statusText = null,
	group,
	now,
	activePreset = '24h',
	defaultOpen = false,
	isPool = true,
}: PoolTimelinePanelProps) {
	// The pool's own severity, from its own state line. Threaded to the aggregate
	// band, the status dot and the header pill so the card speaks with one voice —
	// per-disk rows below keep grading themselves from their own leaf state (#209).
	// The Unknown bucket is not a pool, so it has no pool-level anything to grade.
	const poolSeverity = isPool ? vdevSeverity(health) : 'normal';
	const { hour12 } = useTimeFormat();
	// Collapsible like any other card, but it starts open: with no aggregate band,
	// a collapsed Unknown card would have nothing in its body but the time axis.
	const [open, setOpen] = useState(defaultOpen || !isPool);

	// Narrow store subscriptions. `history`/`activityByPool[pool]` change only when
	// data loads (stable across hover/zoom); the view edges are primitives so a hover
	// re-renders only the crosshair, not the stack.
	const historyMap = useStore(s => s.history);
	const activity = useStore(s => s.activityByPool[pool]) ?? EMPTY_ACTIVITY;
	const tracks = useStore(s => s.tracks);
	const setView = useStore(s => s.setView);
	const vStart = useStore(s => selectView(group)(s)?.start);
	const vEnd = useStore(s => selectView(group)(s)?.end);
	const preset = useStore(s => selectView(group)(s)?.preset ?? activePreset);

	// Per-member history + the folded pool aggregate.
	const members = useMemo(
		() => drives.map(d => ({ drive: d, key: driveKeyOf(d), hist: historyMap[driveKeyOf(d)] })),
		[drives, historyMap],
	);
	// Empty for a non-pool card: there is no aggregate, and an empty list is what
	// the crosshair readout and the stats below read as "nothing to say" rather
	// than inventing a fleet state across unrelated disks.
	const aggSegments = useMemo(
		() =>
			isPool
				? aggregatePoolSegments(
						members.map(m => ({ segments: m.hist?.segments ?? [] })),
						now,
					)
				: [],
		[isPool, members, now],
	);
	const aggData = useMemo(() => ({ segments: aggSegments }), [aggSegments]);

	// Window from the shared view; before it is seeded, fall back to the preset.
	const window = useMemo<TimeWindow>(
		() => (vStart != null && vEnd != null ? { start: vStart, end: vEnd } : presetWindow(activePreset ?? '24h', now)),
		[vStart, vEnd, activePreset, now],
	);

	// Seed the shared view once so the group has a window to patch.
	useEffect(() => {
		if (vStart == null || vEnd == null) {
			setView(group, { ...presetWindow(activePreset ?? '24h', now), preset: activePreset ?? '24h' });
		}
	}, [group, vStart, vEnd, activePreset, now, setView]);

	// NB: the view window is *only* moved by explicit user actions (preset, zoom,
	// pan, jump-to-now). It is never auto-advanced on a `now` tick or a data refresh
	// — doing so yanked the user's zoom/scroll out from under them. The now-marker
	// still tracks live time, and the "live" control re-anchors on demand; data stays
	// fresh via useTimelineData without touching the window.

	// Loading is the page's job (via useTimelineData), not the panel's: the panel
	// stays a pure read of the store so previews/tests can seed fixtures without a
	// refetch clobbering them, mirroring how DriveTimelinePanel works.
	//
	// `now` is the page's `dataAsOf` — the instant the loaded data describes, not a
	// free-running clock — so the marker below and the bands beside it always agree.

	const [stackRef, stackWidth] = useResizeWidth<HTMLDivElement>();
	const trackWidth = Math.max(1, stackWidth);
	// Tracks paint across an overscanned window so an in-flight drag never drags
	// blank track into view (the "holes in the recording" a pan used to open).
	const dpr = useDevicePixelRatio();
	const { scale, offsetPx } = useTimeScale(window, trackWidth, dpr);
	const paintWindow = useMemo(() => overscanWindow(window, offsetPx / trackWidth), [window, offsetPx, trackWidth]);

	const stats = useMemo(() => windowStats(aggSegments, window, now), [aggSegments, window, now]);
	const curState = useMemo(() => stateAt(aggSegments, now, now) ?? UNKNOWN_STATE, [aggSegments, now]);
	const isLive = now >= window.end - 60_000;

	// Virtualization: an off-screen panel collapses to a placeholder so cost scales
	// with visible pools, not total (design §1.4).
	const wrapRef = useRef<HTMLDivElement>(null);
	const visible = usePanelVisible(wrapRef);
	// State-backed (not a ref) so the placeholder height is read at render time
	// without tripping react-hooks/refs. setState bails out when the measured
	// height is unchanged, so the per-render layout effect can't loop.
	const [placeholderH, setPlaceholderH] = useState(0);
	useLayoutEffect(() => {
		if (visible && wrapRef.current) setPlaceholderH(wrapRef.current.offsetHeight);
	}, [visible]);

	// State-backed refs so the gesture/listener hooks re-attach when the surface +
	// pan layer mount (absent while collapsed off-screen on first paint).
	const [surface, setSurface] = useState<HTMLDivElement | null>(null);
	const [layerEl, setLayerEl] = useState<HTMLDivElement | null>(null);

	const fallbackController = useMemo(() => createGroupController(), []);
	const controller = useGroupController(fallbackController);
	useEffect(() => {
		if (!layerEl) return;
		return controller.registerLayer(layerEl);
	}, [controller, layerEl]);
	// A claimed drag slides the bands under a stationary cursor via `--dtp-pan`,
	// but the crosshair reads the *committed* window — so mid-drag its readout is
	// off by the pan offset and the segment highlight it drives lands on the wrong
	// band. You are panning, not inspecting: drop the crosshair for the duration and
	// let the first move after release re-establish it.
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

	// rAF-coalesced crosshair: one setView per frame regardless of mousemove rate.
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
				const rows = layerEl?.children as ArrayLike<TrackBox> | undefined;
				const track = (rows && pickTrackByOffset(rows, hoverY.current)) ?? 'power';
				setView(group, {
					hoverTime: makeScale(window, trackWidth).timeAt(hoverX.current),
					hoverOrigin: { panel: pool, track },
				});
			});
		},
		[group, pool, window, trackWidth, setView, surface, layerEl],
	);
	const onLeave = useCallback(() => {
		if (hoverFrame.current) cancelAnimationFrame(hoverFrame.current);
		hoverFrame.current = 0;
		setView(group, { hoverTime: null, hoverOrigin: null });
	}, [group, setView]);

	const onPreset = useCallback(
		(key: string) => setView(group, { ...presetWindow(key, now), preset: key }),
		[group, now, setView],
	);
	// Snap the window so `now` sits on the right edge, preserving the current span.
	const onJumpNow = useCallback(
		() => setView(group, { start: now - (window.end - window.start), end: now }),
		[group, now, window.start, window.end, setView],
	);

	// Every gesture on the surface — drag-pan, pinch-zoom, wheel, dblclick, keys.
	// Declared after onJumpNow so Home can re-anchor on the live edge.
	useTimelineGestures(surface, {
		window,
		width: trackWidth,
		onDragMove: setPan,
		onPan: w => setView(group, { ...w, preset: null }),
		onZoom: w => setView(group, { ...w, preset: null }),
		onJumpNow,
		// Beyond the pre-rendered overscan margin the drag re-anchors instead of
		// sliding blank track into view.
		maxPanPx: offsetPx,
	});

	// Off-screen: same-height placeholder so the page keeps its scroll geometry.
	if (!visible) {
		return <div ref={wrapRef} aria-hidden style={{ height: placeholderH || 200 }} />;
	}

	const procH = processTrackHeight(activity, now);

	return (
		<div
			ref={wrapRef}
			style={{
				background: 'var(--ink-1)',
				border: 'var(--border-1)',
				borderTop: `2px solid ${isLive ? 'var(--accent)' : 'var(--accent-dim)'}`,
				borderRadius: 'var(--r-md)',
				overflow: 'hidden',
				fontFamily: 'var(--font-mono)',
			}}
		>
			{/* ── header (click to expand into per-disk sections) ── */}
			<div
				data-testid="panel-header"
				onClick={() => setOpen(v => !v)}
				style={{
					padding: '9px 14px 8px',
					borderBottom: '1px solid var(--ink-3)',
					background: 'var(--ink-0)',
					cursor: 'pointer',
					userSelect: 'none',
				}}
			>
				<div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
					<PoolCaret open={open} />
					{isPool && (
						<span
							style={{
								width: 8,
								height: 8,
								borderRadius: '50%',
								flexShrink: 0,
								background: paletteFor(curState, poolSeverity).text,
								boxShadow: curState === 'active' ? '0 0 6px var(--accent)' : 'none',
								animation: curState === 'active' ? 'dtp-pulse 1.6s ease-in-out infinite' : 'none',
							}}
						/>
					)}
					<span style={{ fontFamily: 'var(--font-display)', fontSize: 15, fontWeight: 600, color: 'var(--fg-0)' }}>
						{label ?? pool}
					</span>
					{type && <span className="dtp-poolchip">{type}</span>}
					{/* The pool's raw zpool state, verbatim — the string the user meets
					    again in `zpool status` and in TrueNAS. The `status:` paragraph
					    zpool writes to explain it rides in the tooltip (#209). */}
					{poolSeverity !== 'normal' && health && (
						<span
							data-testid="pool-vdev-pill"
							title={statusText ? `zpool: ${health} — ${statusText}` : `zpool: ${health}`}
							style={{
								fontSize: 9,
								fontWeight: 700,
								letterSpacing: '0.08em',
								color: poolSeverity === 'critical' ? 'var(--alert)' : 'var(--warn)',
							}}
						>
							{health}
						</span>
					)}
					<span style={{ fontSize: 10, color: 'var(--fg-3)', letterSpacing: '0.02em' }}>
						{drives.length} disk{drives.length !== 1 ? 's' : ''}
					</span>
					{/* Pool-level readings only: "asleep 40%" across unrelated disks is a
                statistic about nothing, and the bulk sleep button calls itself
                "Sleep pool". Each disk row below carries its own of both. */}
					{isPool && (
						<div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
							<span style={{ fontSize: 10, color: 'var(--fg-3)' }}>
								asleep <b style={{ color: 'var(--fg-1)', fontWeight: 600 }}>{stats.asleepPct}%</b>
							</span>
							<span style={{ fontSize: 10, color: 'var(--fg-3)' }}>
								wakes{' '}
								<b style={{ color: stats.wakes > 10 ? 'var(--warn)' : 'var(--fg-1)', fontWeight: 600 }}>
									{stats.wakes}
								</b>
							</span>
							<StatusStat state={curState} />
							<SleepDriveButton diskIds={drives.map(d => d.id)} />
						</div>
					)}
				</div>
			</div>

			{/* ── range strip (carries the zoom dropdown — no toolbar) ── */}
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					gap: 8,
					padding: '6px 14px',
					fontSize: 9.5,
					color: 'var(--fg-3)',
					borderBottom: '1px solid var(--ink-3)',
				}}
			>
				<span>
					{fmtDateTime(window.start, hour12)} <span style={{ color: 'var(--ink-4)' }}>→</span>{' '}
					{isLive ? 'now' : fmtDateTime(window.end, hour12)}
				</span>
				<span style={{ color: 'var(--ink-4)' }}>·</span>
				<span>{fmtDur(window.end - window.start)} window</span>
				<div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
					{/* "live" jumps the window so now is on the right edge. The dot becomes a
              directional arrow when the live edge has scrolled out of view. */}
					<button
						type="button"
						onClick={onJumpNow}
						title="Jump to now"
						style={{
							display: 'flex',
							alignItems: 'center',
							gap: 5,
							color: 'var(--ok)',
							background: 'none',
							border: 'none',
							cursor: 'pointer',
							font: 'inherit',
							fontSize: 9.5,
							padding: 0,
						}}
					>
						{now > window.end ? (
							<span style={{ fontSize: 11, lineHeight: 1 }}>→</span>
						) : now < window.start ? (
							<span style={{ fontSize: 11, lineHeight: 1 }}>←</span>
						) : (
							<span
								style={{
									width: 6,
									height: 6,
									borderRadius: '50%',
									background: 'var(--ok)',
									animation: 'dtp-pulse 2s ease-in-out infinite',
								}}
							/>
						)}
						live
					</button>
					<ZoomDropdown value={preset} onChange={onPreset} />
					<TrackTogglesMenu />
				</div>
			</div>

			{/* ── track stack (full width — no left labels) ── */}
			<ProcessHoverProvider>
				<div style={{ padding: '12px 14px 10px', position: 'relative' }}>
					<div ref={stackRef}>
						<div
							ref={setSurface}
							className="dtp-surface"
							// Focusable so the timeline is reachable and drivable without a
							// pointer: ← → pan, + − zoom, Home re-anchors on the live edge.
							tabIndex={0}
							role="group"
							aria-label={`${label ?? pool} pool activity timeline — arrow keys pan, plus and minus zoom`}
							onPointerMove={onMove}
							onPointerLeave={onLeave}
							onPointerCancel={onLeave}
						>
							<div
								ref={setLayerEl}
								data-testid="scroll-layer"
								style={{ display: 'flex', flexDirection: 'column', gap: 6, position: 'relative' }}
							>
								{isPool && tracks.showProcessEvents && (
									<TrackRow id="process" height={procH} offsetPx={offsetPx}>
										<ProcessActivityTrack
											data={activity}
											scale={scale}
											window={paintWindow}
											now={now}
											panelId={pool}
											trackId="process"
											group={group}
										/>
									</TrackRow>
								)}
								{isPool && tracks.showSparkline && (
									<TrackRow id="sparkline" height={SPARKLINE_HEIGHT} offsetPx={offsetPx}>
										<ActivitySparklineTrack
											data={activity}
											scale={scale}
											window={paintWindow}
											now={now}
											panelId={pool}
											trackId="sparkline"
											group={group}
										/>
									</TrackRow>
								)}
								{isPool && (
									<TrackRow id="power" height={POWER_TRACK_HEIGHT} offsetPx={offsetPx}>
										<PowerStateTrack
											data={aggData}
											scale={scale}
											window={paintWindow}
											now={now}
											panelId={pool}
											trackId="power"
											group={group}
											severity={poolSeverity}
										/>
									</TrackRow>
								)}

								{/* ── expanded: a thin POWER section per member disk ── */}
								{open && (
									<div
										style={{
											marginTop: 6,
											paddingTop: 12,
											borderTop: '1px dashed var(--ink-3)',
											display: 'flex',
											flexDirection: 'column',
											gap: 12,
										}}
									>
										{members.map((m, i) => {
											const segs = m.hist?.segments ?? [];
											const dStat = windowStats(segs, window, now);
											const dState = stateAt(segs, now, now) ?? UNKNOWN_STATE;
											return (
												<div
													key={m.key}
													style={{
														display: 'flex',
														flexDirection: 'column',
														gap: 5,
														borderTop: i > 0 ? '1px solid var(--ink-3)' : undefined,
														paddingTop: i > 0 ? 12 : 0,
													}}
												>
													<div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
														<span
															style={{
																width: 6,
																height: 6,
																borderRadius: '50%',
																flexShrink: 0,
																background: paletteFor(dState, vdevSeverity(m.drive.vdev_state)).text,
																boxShadow: dState === 'active' ? '0 0 5px var(--accent)' : 'none',
																animation: dState === 'active' ? 'dtp-pulse 1.6s ease-in-out infinite' : 'none',
															}}
														/>
														<span style={{ fontSize: 11, fontWeight: 600, color: 'var(--fg-0)', whiteSpace: 'nowrap' }}>
															{m.drive.label ?? m.drive.device}
														</span>
														{/* The raw zpool state, verbatim — it is the string the user
														    will meet again in `zpool status` and in TrueNAS (#209). */}
														{vdevSeverity(m.drive.vdev_state) !== 'normal' && m.drive.vdev_state && (
															<span
																data-testid="pool-drive-vdev"
																title={vdevTooltip({
																	state: m.drive.vdev_state,
																	note: m.drive.vdev_note,
																	read: m.drive.vdev_read,
																	write: m.drive.vdev_write,
																	cksum: m.drive.vdev_cksum,
																})}
																style={{
																	fontSize: 9,
																	fontWeight: 700,
																	letterSpacing: '0.08em',
																	color:
																		vdevSeverity(m.drive.vdev_state) === 'critical' ? 'var(--alert)' : 'var(--warn)',
																}}
															>
																{m.drive.vdev_state}
															</span>
														)}
														{m.drive.model && (
															<span style={{ fontSize: 9, color: 'var(--fg-3)', letterSpacing: '0.02em' }}>
																{m.drive.model}
															</span>
														)}
														<div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
															<span style={{ fontSize: 9.5, color: 'var(--fg-3)' }}>
																asleep <b style={{ color: 'var(--fg-1)', fontWeight: 600 }}>{dStat.asleepPct}%</b>
															</span>
															<span style={{ fontSize: 9.5, color: 'var(--fg-3)' }}>
																wakes{' '}
																<b style={{ color: dStat.wakes > 10 ? 'var(--warn)' : 'var(--fg-1)', fontWeight: 600 }}>
																	{dStat.wakes}
																</b>
															</span>
															<StatusStat state={dState} />
															<SleepDriveButton diskIds={[m.drive.id]} size="sm" />
														</div>
													</div>
													<TrackRow id={`disk:${m.key}`} height={14} offsetPx={offsetPx}>
														<PowerStateTrack
															severity={vdevSeverity(m.drive.vdev_state)}
															data={{ segments: segs }}
															scale={scale}
															window={paintWindow}
															now={now}
															panelId={pool}
															trackId={`disk:${m.key}`}
															group={group}
														/>
													</TrackRow>
												</div>
											);
										})}
									</div>
								)}

								<TrackRow id="axis" height={TIME_AXIS_HEIGHT} offsetPx={offsetPx}>
									<TimeAxisTrack
										data={null}
										scale={scale}
										window={paintWindow}
										now={now}
										panelId={pool}
										trackId="axis"
										group={group}
									/>
								</TrackRow>

								{/* now-marker lives INSIDE the pan layer (reads --dtp-pan) so it
                    slides with the bands during a drag, then re-renders on commit. */}
								<div
									style={{
										position: 'absolute',
										inset: 0,
										transform: `translateX(calc(var(--dtp-pan, 0px) - ${offsetPx}px))`,
										pointerEvents: 'none',
									}}
								>
									<NowMarker window={paintWindow} width={scale.width} now={now} style={tracks.nowMarkerStyle} />
								</div>
							</div>
							<CrosshairOverlay group={group} window={window} width={trackWidth} segments={aggSegments} now={now} />
						</div>
					</div>
				</div>
			</ProcessHoverProvider>
		</div>
	);
}
