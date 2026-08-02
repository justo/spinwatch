import { useCallback, useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { TimelineWakeEvent } from '@spinwatch/shared';
import { wakeMarks, type WakeMark } from '../lib/wakeMarks';
import { fmtClock } from '../lib/format';
import { useTimeFormat } from '../../../hooks/useTimeFormat';
import type { TimeScale, TimeWindow } from './TrackDefinition';

// Matches `.ds-wake-tip`'s max-width — needed up front to keep a dot near the
// right edge (or any dot on a phone) from opening its tooltip off screen.
const TIP_W = 320;
const TIP_MARGIN = 8;
// Wakes listed in a folded dot's tooltip before it collapses to "+N more".
const TIP_WAKE_LIMIT = 5;

interface Tip {
	mark: WakeMark;
	left: number;
	top: number;
}

// Wake markers overlaid on the power track: one orange dot per spin-up instant,
// with wakes too close together to draw apart folded into a shared dot. A band
// says the drive was awake; the dot says something woke it, and its tooltip says
// what. Sits above the bands and the hover sublayers, so a dot is always hittable.
// The tooltip is portalled to <body> so the track row's pan-clip can't eat it.
export function WakeMarkerLayer({
	events,
	scale,
	window,
}: {
	events: TimelineWakeEvent[];
	scale: TimeScale;
	window: TimeWindow;
}) {
	const marks = useMemo(() => wakeMarks(events, window, scale), [events, window, scale]);
	const { hour12 } = useTimeFormat();
	const [tip, setTip] = useState<Tip | null>(null);

	const close = useCallback(() => setTip(null), []);

	const show = useCallback((mark: WakeMark, target: Element) => {
		const r = target.getBoundingClientRect();
		const maxLeft = document.documentElement.clientWidth - TIP_W - TIP_MARGIN;
		// `.ds-wake-tip` translates itself up by its own height, so `top` is the
		// tooltip's bottom edge: park it just above the dot.
		setTip({ mark, left: Math.max(TIP_MARGIN, Math.min(r.left, maxLeft)), top: r.top - 6 });
	}, []);

	// Touch has no "leave": a tap opens the tooltip and the next press anywhere off
	// a dot dismisses it. Bound only while a tip is open, so idle panels cost nothing.
	useEffect(() => {
		if (!tip) return;
		const dismiss = (e: Event) => {
			if (!(e.target as Element | null)?.closest?.('[data-testid="wake-dot"]')) close();
		};
		document.addEventListener('pointerdown', dismiss);
		return () => document.removeEventListener('pointerdown', dismiss);
	}, [tip, close]);

	const onEnter = (mark: WakeMark) => (e: ReactPointerEvent) => {
		if (e.pointerType !== 'touch') show(mark, e.currentTarget);
	};
	const onLeave = (e: ReactPointerEvent) => {
		if (e.pointerType !== 'touch') close();
	};
	// Touch gets its tooltip on press; mouse already has one from pointerenter.
	const onDown = (mark: WakeMark) => (e: ReactPointerEvent) => {
		if (e.pointerType === 'touch') show(mark, e.currentTarget);
	};

	return (
		<>
			{marks.map(mark => (
				<span
					key={mark.key}
					className="ds-wake-dot"
					data-testid="wake-dot"
					data-count={mark.items.length > 1 ? mark.items.length : undefined}
					title={mark.items.length > 1 ? `${mark.items.length} wakes` : `woke disk · ${mark.items[0].waker}`}
					onPointerEnter={onEnter(mark)}
					onPointerLeave={onLeave}
					onPointerDown={onDown(mark)}
					style={{ left: mark.x }}
				/>
			))}

			{tip && createPortal(<WakeTip tip={tip} hour12={hour12} />, document.body)}
		</>
	);
}

// The dot-anchored readout: what woke the disk, when, and how sure the attribution
// is. A folded dot lists each wake it swallowed — the detail a merged mark gives
// up has to come back somewhere.
function WakeTip({ tip, hour12 }: { tip: Tip; hour12: boolean }) {
	const { items } = tip.mark;
	return (
		<div data-testid="wake-tooltip" role="tooltip" className="ds-wake-tip" style={{ left: tip.left, top: tip.top }}>
			<div className="ds-wake-tip-head">WOKE DISK</div>
			{items.slice(0, TIP_WAKE_LIMIT).map((w, i) => (
				<div className="ds-wake-tip-row" key={`${w.at}-${i}`}>
					<span className="ds-wake-tip-dim">{fmtClock(w.at, hour12)}</span>
					<span className="ds-wake-tip-proc">{w.waker}</span>
					<span className={`ds-wake-tip-conf ds-wake-tip-conf--${w.confidence}`}>{w.confidence}</span>
				</div>
			))}
			{items.length > TIP_WAKE_LIMIT && (
				<div className="ds-wake-tip-row ds-wake-tip-dim">+{items.length - TIP_WAKE_LIMIT} more</div>
			)}
		</div>
	);
}
