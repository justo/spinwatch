import { useState } from 'react';
import { makeScale, type TimeWindow } from './lib/timeWindow';
import { TIME_AXIS_HEIGHT } from './tracks/TimeAxisTrack';

/** How the live instant is drawn. Persisted per-browser in the track config. */
export type NowMarkerStyle = 'line' | 'caret';

export interface NowMarkerProps {
	window: TimeWindow;
	width: number;
	now: number; // epoch ms
	style?: NowMarkerStyle;
}

const NOW_COLOR = '#F2933C';

// The live instant. Once you scroll or zoom off the live edge, "now" is no longer
// the right edge of the window — this keeps it findable. Hidden when now falls
// outside the window.
//
// Two presentations, because they trade off differently:
//
//   line  — a hairline across the whole stack. Precise: it lets you read the same
//           instant off every drive at once. Also unavoidable, which is the cost —
//           on a live dashboard it draws the eye permanently.
//   caret — a tick on the time axis, pointing up at the tracks. Stays out of the
//           data, which is what you actually came to read, and reads as part of the
//           scale rather than an overlay on the recording.
export function NowMarker({ window, width, now, style = 'line' }: NowMarkerProps) {
	if (now < window.start || now > window.end) return null;
	const x = makeScale(window, width).xOf(now);
	return style === 'caret' ? <NowCaret x={x} /> : <NowLine x={x} />;
}

function NowLine({ x }: { x: number }) {
	return (
		<div
			data-testid="now-marker"
			data-marker-style="line"
			style={{
				position: 'absolute',
				top: 0,
				bottom: 0,
				left: x,
				width: 1,
				marginLeft: -0.5,
				background: NOW_COLOR,
				boxShadow: `0 0 6px ${NOW_COLOR}b3`,
				pointerEvents: 'none',
				zIndex: 3,
			}}
		/>
	);
}

// The caret sits ON the axis row rather than above it, so it reads as a scale
// marker. It keeps a short stem into the track above: without one the triangle
// alone is hard to line up against a band edge at a coarse zoom, which is the
// precision the full-height line was buying.
const CARET_W = 9;
const CARET_H = 6;
const STEM_H = 5;

function NowCaret({ x }: { x: number }) {
	const [hover, setHover] = useState(false);
	return (
		<div
			data-testid="now-marker"
			data-marker-style="caret"
			onPointerEnter={() => setHover(true)}
			onPointerLeave={() => setHover(false)}
			style={{
				position: 'absolute',
				left: x,
				bottom: TIME_AXIS_HEIGHT - CARET_H,
				width: CARET_W,
				height: CARET_H + STEM_H,
				marginLeft: -CARET_W / 2,
				// The one interactive thing in an otherwise pointer-transparent overlay,
				// so the NOW label can be hovered without the surface losing its gestures
				// (a press still reaches the panel — this only claims hover).
				pointerEvents: 'auto',
				zIndex: 3,
			}}
		>
			<div
				style={{
					position: 'absolute',
					left: CARET_W / 2 - 0.5,
					top: 0,
					width: 1,
					height: STEM_H,
					background: NOW_COLOR,
					opacity: 0.55,
				}}
			/>
			<svg
				width={CARET_W}
				height={CARET_H}
				viewBox="0 0 9 6"
				style={{ position: 'absolute', left: 0, top: STEM_H, display: 'block' }}
				aria-hidden="true"
			>
				<path d="M4.5 0L9 6H0Z" fill={NOW_COLOR} />
			</svg>
			{hover && (
				<span
					data-testid="now-caret-label"
					style={{
						position: 'absolute',
						bottom: '100%',
						left: '50%',
						transform: 'translateX(-50%)',
						marginBottom: 3,
						padding: '1px 5px',
						borderRadius: 2,
						background: NOW_COLOR,
						color: 'var(--ink-0, #0B1020)',
						font: '600 9px/1.4 var(--font-mono)',
						letterSpacing: '0.08em',
						whiteSpace: 'nowrap',
						pointerEvents: 'none',
					}}
				>
					NOW
				</span>
			)}
		</div>
	);
}
