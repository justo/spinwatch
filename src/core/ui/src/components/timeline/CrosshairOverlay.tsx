import { POWER_STATE_BY_KEY, UNKNOWN_STATE } from '@spinwatch/shared';
import { useLayoutEffect, useRef } from 'react';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { selectView, useStore } from '../../store';
import { fmtClock, fmtDay, fmtDur } from './lib/format';
import { type StateSeries, segmentAt } from './lib/stateSeries';
import { makeScale, type TimeWindow } from './lib/timeWindow';
import { NODATA_HATCH, paletteFor } from './tracks/powerStatePalette';

export interface CrosshairOverlayProps {
	group: string;
	window: TimeWindow;
	width: number;
	/** Power history for the hovered drive, so the readout can report the state
	 *  under the cursor (design "Tooltips · crosshair" — active vs asleep). */
	series: StateSeries;
	/** Reference "today" — the hover label appends a date when it lands on a
	 *  different calendar day. Defaults to the real now. */
	now?: number;
}

// A 1px vertical line + a state/time readout at the group's shared hover position.
// It subscribes to `hoverTime` ALONE so mouse movement re-renders only this overlay,
// never the track stack. Hidden when there is no hover or it falls off-window. The
// readout — a power-state dot + label (ACTIVE / SLEEP / …) + timestamp — sits at the
// bottom over the x-axis, distinct from the bar-anchored process tooltip above.
export function CrosshairOverlay({ group, window, width, series, now = Date.now() }: CrosshairOverlayProps) {
	const hoverTime = useStore(s => selectView(group)(s)?.hoverTime ?? null);
	const { hour12 } = useTimeFormat();
	const readout = useRef<HTMLDivElement>(null);
	const inWindow = hoverTime !== null && hoverTime >= window.start && hoverTime <= window.end;
	const x = inWindow ? makeScale(window, width).xOf(hoverTime) : 0;
	// Near the right edge, anchor the readout to the left of the line so it can't clip.
	const flip = x > width - 210;
	// On a narrow track it can be wider than the room on either side: pull it back in,
	// and wrap it if it is wider than the whole track.
	useLayoutEffect(() => {
		const el = readout.current;
		if (!el) return;
		el.style.width = '';
		el.style.flexWrap = '';
		let w = el.offsetWidth;
		if (w > width) {
			el.style.width = `${width}px`;
			el.style.flexWrap = 'wrap';
			w = width;
		}
		const left = flip ? x - 4 - w : x + 4;
		const shift = Math.max(0, Math.min(left, width - w)) - left;
		el.style.transform = shift ? `translateX(${shift}px)` : '';
	});
	if (!inWindow) return null;

	const segment = segmentAt(series, hoverTime, now);
	const state = segment?.state ?? UNKNOWN_STATE;
	const style = paletteFor(state);
	const stateLabel = POWER_STATE_BY_KEY[state]?.label ?? state.toUpperCase();

	// Append the date only when the hovered instant is on a different day than now.
	const sameDay = new Date(hoverTime).toDateString() === new Date(now).toDateString();
	const timeLabel = sameDay ? fmtClock(hoverTime, hour12) : `${fmtClock(hoverTime, hour12)}, ${fmtDay(hoverTime)}`;
	const durLabel = segment ? fmtDur((segment.endedAt ?? now) - segment.startedAt) : null;

	return (
		<div
			data-testid="crosshair"
			style={{
				position: 'absolute',
				top: 0,
				bottom: 0,
				left: x,
				width: 1,
				background: 'var(--accent-dim)',
				pointerEvents: 'none',
				zIndex: 4,
			}}
		>
			<div
				ref={readout}
				style={{
					position: 'absolute',
					boxSizing: 'border-box',
					bottom: 2,
					left: flip ? undefined : 4,
					right: flip ? 4 : undefined,
					display: 'flex',
					alignItems: 'center',
					gap: 6,
					background: 'var(--ink-1)',
					border: 'var(--border-1)',
					borderRadius: 'var(--r-sm, 3px)',
					padding: '2px 6px',
					boxShadow: '0 0 0 1px var(--ink-3)',
					whiteSpace: 'nowrap',
				}}
			>
				<span
					data-testid="crosshair-state-dot"
					style={{
						width: 8,
						height: 8,
						borderRadius: 2,
						flexShrink: 0,
						background: state === UNKNOWN_STATE ? NODATA_HATCH : style.fill,
					}}
				/>
				<span style={{ fontSize: 9, fontWeight: 600, letterSpacing: '0.04em', color: style.text }}>{stateLabel}</span>
				<span style={{ fontSize: 9, color: 'var(--fg-2)' }}>{timeLabel}</span>
				{durLabel && (
					<span data-testid="crosshair-duration" style={{ fontSize: 9, color: 'var(--fg-2)' }}>
						· {durLabel}
					</span>
				)}
			</div>
		</div>
	);
}
