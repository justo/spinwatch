import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
	containerIdentityLabel,
	isCauseBar,
	isMaintenanceBar,
	isProcessBar,
	maintenanceLabel,
	type TimelineBar,
	type TimelineProcessEvent,
} from '@spinwatch/shared';
import {
	extentOf,
	layoutProcessBars,
	processLaneCount,
	summarizeCluster,
	processLabel,
	type ProcessBar,
	MAX_PROCESS_LANES,
	MIN_BAR_PX,
} from '../lib/processLayout';
import { SHADE_HATCH, stripeUrl } from '../lib/hatch';
import { fmtClock, fmtDur } from '../lib/format';
import { useTimelineInteractions } from '../hooks/useTimelineInteractions';
import { useProcessHover } from '../ProcessHoverContext';
import { useTimeFormat } from '../../../hooks/useTimeFormat';
import { useStore, selectCauseHighlight, selectSelectedDetail, selectSelectedIdentityId } from '../../../store';
import { causeFromDatum, identityFromDatum, maintenanceFromDatum } from '../lib/processSelection';
import { barMatchesCause } from '../lib/causeMatch';
import { ClockIcon } from '../../ui/ClockIcon';
import type { TrackRenderProps } from './TrackDefinition';
import { ArrowIcon } from '../../ui/ArrowIcon';

export const PROCESS_LANE_H = 13;
export const PROCESS_LANE_GAP = 2;
// What is painted is slimmer than the lane it lives in: a solid 10px pill, or a 10px
// dot for a run too short to be one. The lane stays 13px so a hover target keeps
// its size — the transparent `hit` child pads the painted shape back out to it.
const PILL_H = 10;
const DOT_D = PILL_H;

// Tooltip geometry, needed up front to keep it inside the viewport on a phone.
const TIP_W = 220;
const TIP_MARGIN = 8;
// Below this width a scheduled bar has no room for its clock glyph.
const CLOCK_MIN_W = 14;
// Below this width a cluster has no room for its count, so the striped fill alone
// carries the "several sessions" reading.
const COUNT_LABEL_MIN_W = 26;
// Processes listed by name in a cluster tooltip before it collapses to "+N more".
const TIP_PROCESS_LIMIT = 4;
// Vertical stripes for the container glyph, as SVG for the same reason as the
// cluster hatch: at these hairline widths a gradient is engine-dependent mush.
const CONTAINER_STRIPES = stripeUrl({ line: '#7CE7FF', opacity: 0.85, tile: 3, strokeWidth: 1 });

// A small CSS-drawn corrugated-box glyph standing in for a container runtime,
// ported from the design's ProcTooltip (avoids a trademarked runtime logo).
function ContainerIcon() {
	return (
		<span
			aria-hidden
			style={{
				display: 'inline-block',
				width: 11,
				height: 8,
				flexShrink: 0,
				border: '1px solid var(--accent)',
				borderRadius: 1.5,
				backgroundImage: CONTAINER_STRIPES,
				opacity: 0.85,
			}}
		/>
	);
}

// Height grows with lane count so overlapping sessions never collide, but the lane
// budget caps it — a pool with 400 concurrent sessions gets the same 5 rows as one
// with 6, and the surplus folds into clusters instead of pushing the axis off
// screen. Callers that have the render's `now` should pass it, so the height and
// the layout inside the track agree on how far an open session extends; the
// registry has no clock at sizing time and falls back to wall-clock (the lane cap
// keeps the difference from moving the answer, and reading it here rather than in
// a render body keeps the panel's render pure).
export function processTrackHeight(data: TimelineBar[], now = Date.now()): number {
	const lanes = processLaneCount(data, now);
	return lanes * PROCESS_LANE_H + (lanes - 1) * PROCESS_LANE_GAP;
}

interface Tip {
	bar: ProcessBar;
	left: number;
	/** The bar's viewport top and bottom: the tip sits above it, or below when there is no room. */
	top: number;
	bottom: number;
	/** Opened by a tap on a bar that has a detail view: a second tap opens it. */
	tapAgain?: boolean;
}

const TIP_GAP = 6;

// Centred on the cursor rather than the bar, so a bar wider than the screen still
// opens its tip where the user is looking.
function tipLeft(clientX: number): number {
	const maxLeft = document.documentElement.clientWidth - TIP_W - TIP_MARGIN;
	return Math.max(TIP_MARGIN, Math.min(clientX - TIP_W / 2, maxLeft));
}

// Windowed process-activity track: IO sessions lane-packed into bars, with runs too
// close together to tell apart merged into clusters, so the painted bar count is
// bounded by width rather than by event count. Each bar owns its hover (a
// bar-anchored tooltip + publishes to the panel's process-hover channel so the
// power track can spotlight it) and click (→ app-level emit). Panel gestures live
// on the container, so a press on empty track space still pans (design §2.3). The
// tooltip is portalled to <body> so the track row's pan-clip can't eat it.
export function ProcessActivityTrack({
	data,
	scale,
	window,
	now,
	panelId,
	trackId,
	group,
}: TrackRenderProps<TimelineBar[]>) {
	const { bars } = useMemo(
		() => layoutProcessBars(data, window, scale, now, { maxLanes: MAX_PROCESS_LANES }),
		[data, window, scale, now],
	);
	const { emit } = useTimelineInteractions();
	const { setHovered } = useProcessHover();
	const { hour12 } = useTimeFormat();
	const selectedIdentity = useStore(selectSelectedIdentityId);
	const selectedDetail = useStore(selectSelectedDetail);
	const selectedCause = selectedDetail?.kind === 'cause' ? selectedDetail : null;
	const highlight = useStore(selectCauseHighlight(group));
	// Derived once per layout, not per hover: a sweep down the Wake Causes card
	// re-renders every track in the group.
	const derived = useMemo(
		() =>
			bars.map(bar => {
				const first = bar.items[0]!;
				const maint = isMaintenanceBar(first);
				const datum = bar.items.length > 1 ? bar.items : first;
				const cause = causeFromDatum(datum);
				return { datum, maint, cause, identity: maint || cause ? null : identityFromDatum(datum) };
			}),
		[bars],
	);
	const lit = useMemo(() => {
		if (!highlight) return null;
		const out = new Map<string, { wake: boolean; marks: { x: number; w: number }[] }>();
		for (const bar of bars) {
			const wakers = bar.items.filter(item => barMatchesCause(item, highlight));
			if (wakers.length === 0) continue;
			const woken = wakers.filter(item => item.wokeDisk);
			const wake = woken.length === bar.items.length;
			out.set(bar.key, { wake, marks: wake ? [] : woken.map(item => extentOf(item, scale, now, MIN_BAR_PX)) });
		}
		return out;
	}, [bars, highlight, scale, now]);
	const [tip, setTip] = useState<Tip | null>(null);
	const tipRef = useRef<HTMLDivElement>(null);

	const close = useCallback(() => {
		setHovered(null);
		setTip(null);
	}, [setHovered]);

	const show = useCallback(
		(bar: ProcessBar, target: Element, clientX: number, tapAgain = false) => {
			const r = target.getBoundingClientRect();
			// Spotlighting the power track is a single-session affair; a cluster spans
			// too much time for the scrim to mean anything.
			// Spotlighting the power track only makes sense for a single process
			// session — a cluster spans too much time, and maintenance is pool-wide
			// rather than something one drive did.
			const only = bar.items.length === 1 ? bar.items[0] : null;
			setHovered(only && isProcessBar(only) ? only : null);
			setTip({ bar, left: tipLeft(clientX), top: r.top, bottom: r.bottom, tapAgain });
		},
		[setHovered],
	);

	// Touch has no "leave": a tap opens the tooltip and the next press anywhere off
	// a bar dismisses it. Bound only while a tip is open, so idle panels cost nothing.
	useEffect(() => {
		if (!tip) return;
		const dismiss = (e: Event) => {
			if (!(e.target as Element | null)?.closest?.('[data-testid="process-bar"]')) close();
		};
		document.addEventListener('pointerdown', dismiss);
		return () => document.removeEventListener('pointerdown', dismiss);
	}, [tip, close]);

	const onEnter = (bar: ProcessBar) => (e: ReactPointerEvent) => {
		if (e.pointerType !== 'touch') show(bar, e.currentTarget, e.clientX);
	};
	// Follows the cursor along the bar by writing the DOM directly: a state update
	// here would re-render every bar in the track per mouse move.
	const onMove = (e: ReactPointerEvent) => {
		if (e.pointerType !== 'touch' && tipRef.current) tipRef.current.style.left = `${tipLeft(e.clientX)}px`;
	};
	const onLeave = (e: ReactPointerEvent) => {
		if (e.pointerType !== 'touch') close();
	};
	// Touch previews on the first tap and opens on the second. Not on press: a swipe
	// to pan or scroll starts with one, and would pop a tooltip on whatever it began over.
	const pointerType = useRef('mouse');
	const onDown = (e: ReactPointerEvent) => {
		pointerType.current = e.pointerType;
	};
	const onTap = (bar: ProcessBar, datum: unknown, opens: boolean) => (e: ReactMouseEvent) => {
		if (pointerType.current === 'touch' && tip?.bar.key !== bar.key) {
			show(bar, e.currentTarget, e.clientX, opens);
			return;
		}
		if (pointerType.current === 'touch') close();
		emit({ trackId, panelId, datum, kind: 'click' });
	};

	return (
		<div style={{ position: 'relative', width: scale.width, height: '100%' }}>
			{bars.map((bar, i) => {
				const cluster = bar.items.length > 1;
				// Selection is by *identity*, not by bar, so opening the panel lights up
				// every run of that process in the window at once. That is the more
				// useful reading — "here is everywhere this thing touched the pool" —
				// and it costs nothing over highlighting the single bar clicked.
				const first = bar.items[0]!;
				const { datum, maint, cause, identity: barIdentity } = derived[i]!;
				const selected =
					(selectedIdentity !== null && barIdentity === selectedIdentity) ||
					(selectedCause !== null &&
						cause !== null &&
						cause.source === selectedCause.source &&
						cause.name === selectedCause.name &&
						cause.pool === selectedCause.pool);
				// A cluster lights when anything folded into it is the hovered cause. A lit
				// bar drops every other tint and says only woke (orange) or didn't (blue).
				const hot = lit?.get(bar.key) ?? null;
				const dim = lit !== null && hot === null;
				const scheduled = barScheduled(bar);
				const tintScheduled = scheduled && !hot;
				const tintMaint = maint && !hot;
				const marks = hot ? hot.marks : bar.wakeMarks;
				// A cluster that is not all wakes keeps the process fill and marks only
				// its wakers orange, so the wake covers the session rather than the run.
				const wakeFill = hot ? hot.wake : bar.woke && bar.wakeMarks.length === 0;
				// A run too short to be a pill is a dot.
				const dot = !cluster && bar.w <= MIN_BAR_PX + 0.5;
				const shapeH = PILL_H;
				const shapeW = dot ? DOT_D : bar.w;
				// Whole pixels: a fractional left snaps the dot and its hollow centre differently,
				// which reads as an off-centre ring.
				const shapeX = dot ? Math.round(bar.x + (bar.w - DOT_D) / 2) : bar.x;
				const pad = Math.round((PROCESS_LANE_H - shapeH) / 2);
				return (
					<div
						key={bar.key}
						data-testid="process-bar"
						className="dtp-procbar"
						data-process={!cluster && isProcessBar(first) ? first.process : undefined}
						data-maintenance={isMaintenanceBar(first) ? first.operation : undefined}
						data-cause={cause ? cause.source : undefined}
						data-cluster={cluster ? bar.items.length : undefined}
						data-woke={bar.woke ? '' : undefined}
						data-scheduled={scheduled ? '' : undefined}
						data-selected={selected ? '' : undefined}
						data-highlight={hot ? 'lit' : dim ? 'dim' : undefined}
						data-tier={scheduled ? 'scheduled' : maint ? 'maintenance' : bar.woke ? 'wake' : 'process'}
						data-open={bar.open ? '' : undefined}
						aria-label={
							(scheduled && !cluster ? `Scheduled: ${scheduled.name} (${scheduled.schedule}) · ` : '') +
							(cluster ? clusterNoun(bar) : barName(first)) +
							(bar.woke ? ' · woke disk' : '')
						}
						onPointerEnter={onEnter(bar)}
						onPointerMove={onMove}
						onPointerLeave={onLeave}
						onPointerDown={onDown}
						onClick={onTap(bar, datum, !!(maintenanceFromDatum(datum) || cause || barIdentity !== null))}
						style={{
							position: 'absolute',
							left: shapeX,
							width: shapeW,
							top: bar.lane * (PROCESS_LANE_H + PROCESS_LANE_GAP) + pad,
							height: shapeH,
							// A cluster carries a low-contrast diagonal texture so it reads as
							// "several sessions" rather than one long run. The colour stays a
							// theme token on `backgroundColor`; the hatch on top is a neutral
							// SVG that just darkens it, since a data URI cannot read CSS vars.
							//
							// Orange marks what spun the pool up: the session that did, recoloured,
							// or — when no session carries the wake — a bar drawn from the wake.
							// Maintenance is a solid green, distinct from every process colour:
							// it shares the lane so the "what kept my disk awake" question has
							// one answer list, but it is not a process and must not read as
							// one. Green survives the `woke` recolouring: a resilver that spun
							// the pool up is still a resilver, and losing that would trade the
							// rarer fact for the commoner one. The wake is not dropped — it
							// moves to the rim, which is orange for any woken bar whatever
							// filled it, and to the tooltip's WOKE DISK header.
							// Scheduled violet (#236) wins over both, for the reason green does:
							// the wake is still said on the rim and in the tooltip.
							backgroundColor: tintScheduled
								? bar.open
									? 'var(--tier-scheduled)'
									: 'var(--tier-scheduled-dim)'
								: tintMaint
									? bar.open
										? 'var(--ok)'
										: 'var(--ok-2)'
									: wakeFill
										? bar.open
											? 'var(--tier-wake)'
											: 'var(--tier-wake-dim)'
										: bar.open
											? 'var(--accent)'
											: 'var(--accent-dim)',
							backgroundImage: cluster ? SHADE_HATCH : undefined,
							// A halo, so a 2px-wide bar is still findable once selected — at
							// that size a rim colour alone is a single pixel nobody will spot.
							boxShadow: selected ? '0 0 0 1.5px var(--fg-0)' : undefined,
							opacity: dim ? 0.2 : undefined,
							transition: 'opacity 120ms, filter 120ms',
							borderRadius: shapeH / 2,
							cursor: 'pointer',
						}}
					>
						<span
							aria-hidden
							style={{ position: 'absolute', top: -pad, bottom: -pad, left: dot ? -pad : 0, right: dot ? -pad : 0 }}
						/>
						{marks.map(m => (
							<span
								key={m.x}
								data-testid="wake-mark"
								style={{
									position: 'absolute',
									left: m.x - bar.x,
									width: m.w,
									top: 0,
									bottom: 0,
									borderRadius: shapeH / 2,
									backgroundColor: 'var(--tier-wake)',
									pointerEvents: 'none',
								}}
							/>
						))}
						{scheduled && !cluster && !dot && bar.w >= CLOCK_MIN_W && (
							<span
								style={{
									position: 'absolute',
									left: 2,
									top: 0,
									bottom: 0,
									display: 'flex',
									alignItems: 'center',
									color: 'var(--ink-0)',
									pointerEvents: 'none',
								}}
							>
								<ClockIcon size={7} />
							</span>
						)}
						{cluster && bar.w >= COUNT_LABEL_MIN_W && (
							<span
								style={{
									position: 'absolute',
									inset: 0,
									display: 'flex',
									alignItems: 'center',
									justifyContent: 'center',
									fontFamily: 'var(--font-mono)',
									fontSize: 8,
									fontWeight: 600,
									color: 'var(--ink-0)',
									pointerEvents: 'none',
								}}
							>
								{bar.items.length}
							</span>
						)}
					</div>
				);
			})}

			{tip && createPortal(<ProcessTip tip={tip} tipRef={tipRef} now={now} hour12={hour12} />, document.body)}
		</div>
	);
}

function barName(bar: TimelineBar): string {
	if (isMaintenanceBar(bar)) return `ZFS ${maintenanceLabel(bar.operation)}`;
	if (isCauseBar(bar)) return bar.name;
	return processLabel(bar.process, bar.rawProcess);
}

function clusterNoun(bar: ProcessBar): string {
	if (bar.items.every(isMaintenanceBar)) return `${bar.items.length} runs`;
	const causes = bar.items.filter(isCauseBar).length;
	const noun = causes === bar.items.length ? 'wakes' : causes === 0 ? 'sessions' : 'items';
	return `${bar.items.length} ${noun}`;
}

// A cluster is scheduled only when every session in it is; one unscheduled run
// folded in would otherwise be painted as something it was not.
function barScheduled(bar: ProcessBar) {
	const first = bar.items[0]?.scheduled ?? null;
	return first && bar.items.every(item => item.scheduled) ? first : null;
}

// The bar-anchored readout. A single session shows what it was; a cluster shows how
// many and which processes dominated it — the detail a merged bar gives up has to
// come back somewhere.
function ProcessTip({
	tip,
	tipRef,
	now,
	hour12,
}: {
	tip: Tip;
	tipRef: RefObject<HTMLDivElement | null>;
	now: number;
	hour12: boolean;
}) {
	const { bar } = tip;
	// Above the bar unless that would run off the top of the viewport.
	useLayoutEffect(() => {
		const el = tipRef.current;
		if (!el) return;
		const above = tip.top - TIP_GAP - el.offsetHeight;
		el.style.top = `${above >= TIP_MARGIN ? above : tip.bottom + TIP_GAP}px`;
	}, [tip, tipRef]);
	const cluster = bar.items.length > 1;
	const end = bar.endedAt ?? now;
	const maintRuns = useMemo(
		() => (cluster ? bar.items.filter(isMaintenanceBar).sort((a, b) => a.startedAt - b.startedAt) : []),
		[cluster, bar.items],
	);
	const summary = useMemo(() => (cluster ? summarizeCluster(bar.items) : null), [cluster, bar.items]);
	const single = cluster ? null : bar.items[0];
	const singleMaint = single && isMaintenanceBar(single) ? single : null;
	const singleCause = single && isCauseBar(single) ? single : null;
	const singleProc: TimelineProcessEvent | null = single && isProcessBar(single) ? single : null;
	const scheduled = single?.scheduled ?? null;

	return (
		<div
			ref={tipRef}
			data-testid="process-tooltip"
			role="tooltip"
			style={{
				position: 'fixed',
				left: tip.left,
				top: tip.bottom + TIP_GAP,
				zIndex: 50,
				width: TIP_W,
				pointerEvents: 'none',
				background: 'var(--ink-1)',
				// The frame picks up the bar's own colour, so a tooltip opened over a
				// crowded track is traceable back to the pill it belongs to.
				border: `1px solid ${bar.woke ? 'var(--tier-wake)' : scheduled ? 'var(--tier-scheduled)' : 'var(--accent)'}`,
				borderRadius: 'var(--r-sm, 3px)',
				padding: '7px 9px',
				fontFamily: 'var(--font-mono)',
				fontSize: 10,
				color: 'var(--fg-1)',
				boxShadow: '0 6px 20px rgba(0,0,0,0.55)',
				display: 'flex',
				flexDirection: 'column',
				gap: 5,
			}}
		>
			{/* Why this bar is orange, said in words. A cluster earns the header when
			    any session folded into it did the waking. */}
			{bar.woke && (
				<div
					data-testid="woke-disk-header"
					style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.12em', color: 'var(--tier-wake)' }}
				>
					WOKE DISK
				</div>
			)}
			{summary ? (
				<>
					<div style={{ color: 'var(--accent)', fontWeight: 600 }}>{clusterNoun(bar)}</div>
					<div style={{ display: 'flex', flexDirection: 'column', gap: 2, color: 'var(--fg-2)' }}>
						{summary.processes.slice(0, TIP_PROCESS_LIMIT).map(p => (
							<div key={p.name} data-woke={p.woke ? '' : undefined} style={{ display: 'flex', gap: 8 }}>
								<span
									style={{
										flex: 1,
										overflow: 'hidden',
										textOverflow: 'ellipsis',
										color: p.woke ? 'var(--tier-wake)' : undefined,
									}}
								>
									{p.name}
									{p.rawName && <span style={{ color: 'var(--fg-3)' }}> ({p.rawName})</span>}
								</span>
								{p.woke && <span style={{ color: 'var(--tier-wake)' }}>woke</span>}
								<span style={{ color: 'var(--fg-3)' }}>×{p.count}</span>
							</div>
						))}
						{summary.processes.length > TIP_PROCESS_LIMIT && (
							<div style={{ color: 'var(--fg-3)' }}>+{summary.processes.length - TIP_PROCESS_LIMIT} more</div>
						)}
						{/* Maintenance runs share a handful of names, so each is listed by when it ran. */}
						{maintRuns.slice(0, TIP_PROCESS_LIMIT).map(m => (
							<div key={m.id} data-testid="maintenance-run" style={{ display: 'flex', gap: 8 }}>
								<span style={{ flex: 1, color: m.wokeDisk ? 'var(--tier-wake)' : 'var(--ok)' }}>{barName(m)}</span>
								<span style={{ color: 'var(--fg-3)' }}>
									{fmtClock(m.startedAt, hour12)} · {fmtDur((m.endedAt ?? now) - m.startedAt)}
								</span>
							</div>
						))}
						{maintRuns.length > TIP_PROCESS_LIMIT && (
							<div style={{ color: 'var(--fg-3)' }}>+{maintRuns.length - TIP_PROCESS_LIMIT} more</div>
						)}
					</div>
				</>
			) : (
				<>
					<div
						style={{
							color: scheduled
								? 'var(--tier-scheduled)'
								: singleMaint
									? 'var(--ok)'
									: singleCause
										? 'var(--tier-wake)'
										: 'var(--accent)',
							fontWeight: 600,
							display: 'flex',
							alignItems: 'center',
							gap: 5,
						}}
					>
						{scheduled && <ClockIcon size={10} title="Scheduled task" />}
						<span>
							{singleMaint || singleCause ? barName((singleMaint ?? singleCause)!) : singleProc?.process}
							{singleProc?.rawProcess && (
								<span style={{ color: 'var(--fg-3)', fontWeight: 400 }}> ({singleProc.rawProcess})</span>
							)}
						</span>
					</div>
					{scheduled && (
						<div data-testid="scheduled-task" style={{ color: 'var(--fg-2)' }}>
							<span style={{ color: 'var(--fg-1)' }}>{scheduled.name}</span>
							<span style={{ color: 'var(--fg-3)' }}> · {scheduled.schedule}</span>
						</div>
					)}
					{singleCause?.detail && (
						<div data-testid="cause-detail" style={{ color: 'var(--fg-2)' }}>
							{singleCause.detail}
						</div>
					)}
					{singleProc && containerIdentityLabel(singleProc) && (
						<div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--fg-2)' }}>
							<ContainerIcon />
							{/* The compose identity when there is one, else the raw container
							    name; the full name stays on hover either way (#172). */}
							<span
								title={singleProc.containerName ?? undefined}
								style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
							>
								{containerIdentityLabel(singleProc)}
							</span>
						</div>
					)}
					{singleProc?.dataset && (
						<div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--fg-3)' }}>
							dataset
							<span style={{ color: 'var(--fg-1)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
								{singleProc.dataset}
							</span>
						</div>
					)}
				</>
			)}

			<div style={{ display: 'flex', gap: 8, color: 'var(--fg-2)', flexWrap: 'wrap' }}>
				<span>{fmtClock(bar.startedAt, hour12)}</span>
				<span style={{ color: 'var(--ink-4)' }}>
					<ArrowIcon size={9} />
				</span>
				<span>{bar.endedAt === null ? 'now' : fmtClock(bar.endedAt, hour12)}</span>
				<span style={{ color: 'var(--fg-3)' }}>· {fmtDur(end - bar.startedAt)}</span>
				{/* The r/w counts that used to sit on their own line below are gone: they
				    counted fanotify events, which the probe already coalesces to one per
				    (pid, path, op) per second, so a process streaming one huge file scored
				    about the same as one touching a handful of small ones — no quantity a
				    reader could act on. fanotify events carry no size, so there is no byte
				    total to put in their place; that would take a block-layer sensor. The
				    counts stay in the DB and still rank primary attribution. `live` moves
				    up here rather than keeping a row to itself. */}
				{bar.open && <span style={{ color: 'var(--fg-3)' }}>· live</span>}
			</div>
			{tip.tapAgain && <div style={{ color: 'var(--accent)' }}>Tap again for details</div>}
		</div>
	);
}
