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
	type SyntheticEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
	containerIdentityLabel,
	isCauseBar,
	isMaintenanceBar,
	isProcessBar,
	scheduledLabel,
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
import { causeFromDatum, identityFromDatum, opensDetail } from '../lib/processSelection';
import { useEscape } from '../hooks/useEscape';
import { barMatchesCause } from '../lib/causeMatch';
import { ClockIcon } from '../../ui/ClockIcon';
import type { TrackRenderProps } from './TrackDefinition';
import { ArrowIcon } from '../../ui/ArrowIcon';

export const PROCESS_LANE_H = 13;
export const PROCESS_LANE_GAP = 2;
// A minimum-width pill is round. Preserve its larger invisible tap target.
const PILL_H = MIN_BAR_PX;
const PAD_Y = Math.round((PROCESS_LANE_H - PILL_H) / 2);
const HIT_SIZE = PILL_H + 2 * PAD_Y;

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
// the layout inside the track agree on how far running maintenance extends; the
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

// The portal is still a React child of the panel, whose crosshair would track the cursor under the tip.
const stop = (e: SyntheticEvent) => e.stopPropagation();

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
	const { bars, laneCount } = useMemo(
		() => layoutProcessBars(data, window, scale, now, { maxLanes: MAX_PROCESS_LANES }),
		[data, window, scale, now],
	);
	const { emit } = useTimelineInteractions();
	const { setHovered } = useProcessHover();
	const { hour12 } = useTimeFormat();
	const selectedIdentity = useStore(selectSelectedIdentityId);
	const selectedDetail = useStore(selectSelectedDetail);
	const selectedCause = selectedDetail?.kind === 'cause' ? selectedDetail : null;
	const selectedGroup = selectedDetail?.kind === 'group' ? selectedDetail.name : null;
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
	const trackRef = useRef<HTMLDivElement>(null);

	// A refresh can extend the bar under an open tooltip.
	const tipBar = tip && (bars.find(bar => bar.key === tip.bar.key) ?? tip.bar);
	// Only a single process session spotlights the power track: a cluster spans too
	// much time, and maintenance is pool-wide.
	const only = tipBar?.items.length === 1 ? tipBar.items[0]! : null;
	const spotlight = only && isProcessBar(only) ? only : null;
	useEffect(() => setHovered(spotlight), [spotlight, setHovered]);

	const setView = useStore(s => s.setView);
	const close = useCallback(() => {
		// Removing the tip from under the cursor fires no leave, which would strand the crosshair.
		if (group && tipRef.current?.matches(':hover')) setView(group, { hoverTime: null, hoverOrigin: null });
		setTip(null);
	}, [group, setView]);

	const show = useCallback((bar: ProcessBar, target: Element, clientX: number, tapAgain = false) => {
		const r = target.getBoundingClientRect();
		setTip({ bar, left: tipLeft(clientX), top: r.top, bottom: r.bottom, tapAgain });
	}, []);

	useEscape(tipBar !== null && tipBar.items.length > 1, close);

	// Touch has no "leave": a tap opens the tooltip and the next press anywhere off
	// a bar dismisses it. Bound only while a tip is open, so idle panels cost nothing.
	useEffect(() => {
		if (!tip) return;
		const dismiss = (e: Event) => {
			const target = e.target as Element | null;
			const bar = target?.closest?.('[data-testid="process-bar"]') ?? null;
			// A bar of this track moves the tip itself; one of another pool's track does not.
			if (!(bar && trackRef.current?.contains(bar)) && !tipRef.current?.contains(target)) close();
		};
		document.addEventListener('pointerdown', dismiss);
		document.addEventListener('scroll', dismiss, true);
		return () => {
			document.removeEventListener('pointerdown', dismiss);
			document.removeEventListener('scroll', dismiss, true);
		};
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
		// React reports leaving the page as entering `window`, which is not a Node.
		const to = e.relatedTarget;
		if (e.pointerType !== 'touch' && !(to instanceof Node && tipRef.current?.contains(to))) close();
	};
	const onOpenRow = (datum: unknown) => {
		close();
		emit({ trackId, panelId, datum, kind: 'click' });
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
		<div ref={trackRef} style={{ position: 'relative', width: scale.width, height: '100%' }}>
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
					(selectedGroup !== null && bar.items.every(b => isProcessBar(b) && b.process === selectedGroup)) ||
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
				const pending = wakePending(bar);
				const incomplete = unresolved(bar);
				const tier = pending
					? 'pending'
					: tintScheduled
						? 'scheduled'
						: tintMaint
							? 'maintenance'
							: wakeFill
								? 'wake'
								: 'process';
				const padX = Math.max(0, (HIT_SIZE - bar.w) / 2);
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
						data-unresolved={incomplete ? '' : undefined}
						data-tier={
							pending ? 'pending' : scheduled ? 'scheduled' : maint ? 'maintenance' : bar.woke ? 'wake' : 'process'
						}
						data-open={bar.open ? '' : undefined}
						aria-label={
							(scheduled && !cluster ? `Scheduled: ${scheduledLabel(scheduled)} (${scheduled.schedule}) · ` : '') +
							(cluster ? clusterNoun(bar) : barName(first)) +
							(bar.woke ? ' · woke disk' : '') +
							(incomplete ? ' · resolving…' : '')
						}
						onPointerEnter={onEnter(bar)}
						onPointerMove={onMove}
						onPointerLeave={onLeave}
						onPointerDown={onDown}
						onClick={onTap(bar, datum, opensDetail(datum))}
						style={{
							position: 'absolute',
							left: bar.x,
							width: bar.w,
							top: bar.lane * (PROCESS_LANE_H + PROCESS_LANE_GAP) + PAD_Y,
							height: PILL_H,
							backgroundColor: pillFill(tier, bar.open),
							backgroundImage: cluster ? SHADE_HATCH : undefined,
							// A halo, so a 2px-wide bar is still findable once selected — at
							// that size a rim colour alone is a single pixel nobody will spot.
							boxShadow: selected ? '0 0 0 1.5px var(--fg-0)' : undefined,
							opacity: dim ? 0.2 : undefined,
							transition: 'opacity 120ms, filter 120ms',
							borderRadius: PILL_H / 2,
							cursor: 'pointer',
						}}
					>
						<span
							aria-hidden
							style={{ position: 'absolute', top: -PAD_Y, bottom: -PAD_Y, left: -padX, right: -padX }}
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
									borderRadius: PILL_H / 2,
									backgroundColor: 'var(--tier-wake)',
									pointerEvents: 'none',
								}}
							/>
						))}
						{scheduled && !cluster && bar.w >= CLOCK_MIN_W && (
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

			{tip &&
				tipBar &&
				createPortal(
					<ProcessTip
						key={tip.bar.key}
						tip={tip}
						bar={tipBar}
						below={tipBar.items.length > 1 && tipBar.lane * 2 >= laneCount}
						tipRef={tipRef}
						now={now}
						hour12={hour12}
						onLeave={onLeave}
						onOpenRow={onOpenRow}
					/>,
					document.body,
				)}
		</div>
	);
}

function pillFill(tier: 'pending' | 'scheduled' | 'maintenance' | 'wake' | 'process', open: boolean) {
	switch (tier) {
		case 'pending':
			return 'var(--tier-pending)';
		case 'scheduled':
			return open ? 'var(--tier-scheduled)' : 'var(--tier-scheduled-dim)';
		case 'maintenance':
			return open ? 'var(--ok)' : 'var(--ok-2)';
		case 'wake':
			return open ? 'var(--tier-wake)' : 'var(--tier-wake-dim)';
		case 'process':
			return open ? 'var(--accent)' : 'var(--accent-dim)';
	}
}

// Still recording, or its wake check has not settled: either way the bar can change.
function unresolved(bar: ProcessBar) {
	return wakePending(bar) || bar.items.some(item => isProcessBar(item) && !item.fromWake && item.open);
}

function wakePending(bar: ProcessBar) {
	return !bar.woke && bar.items.some(item => isProcessBar(item) && item.wakePending);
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
	bar,
	below,
	tipRef,
	now,
	hour12,
	onLeave,
	onOpenRow,
}: {
	tip: Tip;
	bar: ProcessBar;
	/** A tip that catches the cursor opens on the side where it hides fewer lanes. */
	below: boolean;
	tipRef: RefObject<HTMLDivElement | null>;
	now: number;
	hour12: boolean;
	onLeave: (e: ReactPointerEvent) => void;
	onOpenRow: (datum: unknown) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const above = useRef(true);
	const listRef = useRef<HTMLDivElement>(null);
	// Never off the top of the viewport, and rows that do not fit scroll. Expanding keeps the side,
	// or the tip would jump out from under the cursor.
	useLayoutEffect(() => {
		const el = tipRef.current;
		if (!el) return;
		const list = listRef.current;
		const scrolled = list?.scrollTop ?? 0;
		if (list) list.style.maxHeight = '';
		const height = el.offsetHeight;
		const roomAbove = tip.top - TIP_GAP - TIP_MARGIN;
		const roomBelow = window.innerHeight - tip.bottom - TIP_GAP - TIP_MARGIN;
		if (!expanded) {
			const fitsBelow = height <= roomBelow;
			above.current =
				height <= roomAbove ? !(below && fitsBelow) : list !== null && !fitsBelow && roomAbove > roomBelow;
		}
		const room = above.current ? roomAbove : roomBelow;
		if (list && height > room) {
			list.style.maxHeight = `${room - (height - list.offsetHeight)}px`;
			list.scrollTop = scrolled;
		}
		el.style.top = `${above.current ? tip.top - TIP_GAP - el.offsetHeight : tip.bottom + TIP_GAP}px`;
	}, [tip, bar, below, tipRef, expanded]);
	const cluster = bar.items.length > 1;
	const end = bar.endedAt ?? now;
	const maintRuns = useMemo(
		() => (cluster ? bar.items.filter(isMaintenanceBar).sort((a, b) => a.startedAt - b.startedAt) : []),
		[cluster, bar.items],
	);
	const summary = useMemo(() => (cluster ? summarizeCluster(bar.items) : null), [cluster, bar.items]);
	const limit = expanded ? Infinity : TIP_PROCESS_LIMIT;
	const hidden = Math.max(0, (summary?.processes.length ?? 0) - limit) + Math.max(0, maintRuns.length - limit);
	const single = cluster ? null : bar.items[0];
	const singleMaint = single && isMaintenanceBar(single) ? single : null;
	const singleCause = single && isCauseBar(single) ? single : null;
	const singleProc: TimelineProcessEvent | null = single && isProcessBar(single) ? single : null;
	const scheduled = single?.scheduled ?? null;
	const pending = wakePending(bar);

	return (
		<div
			ref={tipRef}
			data-testid="process-tooltip"
			role={cluster ? 'group' : 'tooltip'}
			aria-label={cluster ? clusterNoun(bar) : undefined}
			onPointerLeave={onLeave}
			onPointerDown={stop}
			onPointerMove={stop}
			// Keeps focus where it was, so closing the sidebar can return it there.
			onMouseDown={e => e.preventDefault()}
			style={{
				position: 'fixed',
				left: tip.left,
				top: tip.bottom + TIP_GAP,
				zIndex: 50,
				width: TIP_W,
				pointerEvents: cluster ? 'auto' : 'none',
				background: 'var(--ink-1)',
				// The frame picks up the bar's own colour, so a tooltip opened over a
				// crowded track is traceable back to the pill it belongs to.
				border: `1px solid ${bar.woke ? 'var(--tier-wake)' : pending ? 'var(--tier-pending)' : scheduled ? 'var(--tier-scheduled)' : 'var(--accent)'}`,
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
			{/* Bridges the gap to the bar, so the cursor can cross it without closing the tip. */}
			{cluster && <span aria-hidden style={{ position: 'absolute', inset: -TIP_GAP - 1, zIndex: -1 }} />}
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
			{unresolved(bar) && <div className="dtp-pending-label">RESOLVING…</div>}
			{summary ? (
				<>
					<div style={{ color: 'var(--accent)', fontWeight: 600 }}>{clusterNoun(bar)}</div>
					<div ref={listRef} className="dtp-tiplist">
						{summary.processes.slice(0, limit).map(p => (
							<button
								key={p.key}
								type="button"
								className="dtp-tiprow"
								data-woke={p.woke ? '' : undefined}
								disabled={!opensDetail(p.items)}
								onClick={() => onOpenRow(p.items)}
							>
								<span
									className="dtp-tiprow-name"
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
							</button>
						))}
						{/* Maintenance runs share a handful of names, so each is listed by when it ran. */}
						{maintRuns.slice(0, limit).map(m => (
							<button
								key={m.id}
								type="button"
								className="dtp-tiprow"
								data-testid="maintenance-run"
								onClick={() => onOpenRow(m)}
							>
								<span
									className="dtp-tiprow-name"
									style={{ flex: 1, color: m.wokeDisk ? 'var(--tier-wake)' : 'var(--ok)' }}
								>
									{barName(m)}
								</span>
								<span style={{ color: 'var(--fg-3)' }}>
									{fmtClock(m.startedAt, hour12)} · {fmtDur((m.endedAt ?? now) - m.startedAt)}
								</span>
							</button>
						))}
						{hidden > 0 && (
							<button type="button" className="dtp-tiprow dtp-tiprow--more" onClick={() => setExpanded(true)}>
								<span className="dtp-tiprow-name">+{hidden} more</span>
							</button>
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
							<span style={{ color: 'var(--fg-1)' }}>{scheduledLabel(scheduled)}</span>
							<span style={{ color: 'var(--fg-3)' }}> · {scheduled.schedule}</span>
						</div>
					)}
					{singleCause?.possibleCause && (
						<div style={{ color: 'var(--fg-2)' }}>
							{singleCause.possibleCause.schedule_only ? 'Scheduled · ' : ''}
							{singleCause.possibleCause.name === singleCause.name
								? singleCause.possibleCause.detail
								: singleCause.possibleCause.name}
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
				{/* No r/w counts: a call count is no quantity a reader can act on, and bytes
				    are not captured yet. */}
				{bar.endedAt === null && <span style={{ color: 'var(--fg-3)' }}>· live</span>}
			</div>
			{tip.tapAgain && <div style={{ color: 'var(--accent)' }}>Tap again for details</div>}
		</div>
	);
}
