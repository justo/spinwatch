import { POWER_STATE_BY_KEY, UNKNOWN_STATE } from '@spinwatch/shared';
import { useStore, selectView } from '../../store';
import { makeScale, type TimeWindow } from './lib/timeWindow';
import { fmtClock, fmtClockSeconds, fmtDay, fmtDur } from './lib/format';
import { segmentAt, type StateSeries } from './lib/stateSeries';
import { paletteFor, NODATA_HATCH } from './tracks/powerStatePalette';
import { useTimeFormat } from '../../hooks/useTimeFormat';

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
	if (hoverTime === null || hoverTime < window.start || hoverTime > window.end) return null;
	const x = makeScale(window, width).xOf(hoverTime);

	const segment = segmentAt(series, hoverTime, now);
	const state = segment?.state ?? UNKNOWN_STATE;
	const style = paletteFor(state);
	const stateLabel = POWER_STATE_BY_KEY[state]?.label ?? state.toUpperCase();

	// Append the date only when the hovered instant is on a different day than now.
	const sameDay = new Date(hoverTime).toDateString() === new Date(now).toDateString();
	// Seconds once each is at least a pixel wide, so the label moves with the cursor.
	const showSeconds = window.end - window.start <= width * 1000;
	const clock = (showSeconds ? fmtClockSeconds : fmtClock)(hoverTime, hour12);
	const timeLabel = sameDay ? clock : `${clock}, ${fmtDay(hoverTime)}`;
	const durLabel = segment ? fmtDur((segment.endedAt ?? now) - segment.startedAt) : null;
	const inset = 2;
	// Near the right edge the readout sits left of the line; on a narrow track, from halfway.
	const flip = x > Math.max(width / 2, width - 270);
	const labelOffset = flip ? 'calc(-100% - 3px)' : '4px';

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
				style={{
					position: 'absolute',
					bottom: 2,
					left: 0,
					width: 'max-content',
					maxWidth: Math.max(0, width - 2 * inset),
					boxSizing: 'border-box',
					// Translate percentages refer to the label's own width.
					transform: `translateX(clamp(${inset - x}px, ${labelOffset}, calc(${width - x - inset}px - 100%)))`,
					display: 'flex',
					flexWrap: 'wrap',
					alignItems: 'center',
					gap: '2px 6px',
					background: 'var(--ink-1)',
					border: 'var(--border-1)',
					borderRadius: 'var(--r-sm, 3px)',
					padding: '2px 6px',
					boxShadow: '0 0 0 1px var(--ink-3)',
					overflowWrap: 'anywhere',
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
