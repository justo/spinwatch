import { memo, useMemo } from 'react';
import { RESOLUTION_MS, rulerMarks, type TimeWindow } from '../lib/timeWindow';

const STROKE: Record<0 | 1 | 2, { color: string; opacity: number }> = {
	0: { color: 'var(--ink-4)', opacity: 0.7 },
	1: { color: 'var(--ink-4)', opacity: 0.4 },
	2: { color: 'var(--ink-3)', opacity: 0.6 },
};

// Time after `now` as graph paper on the ruler's own marks, so empty future still
// reads at the current zoom. No line finer than the data's resolution.
function FutureGridImpl({ window, width, now }: { window: TimeWindow; width: number; now: number }) {
	const span = window.end - window.start;
	const x0 = Math.max(0, ((now - window.start) / span) * width);
	const lines = useMemo(
		() =>
			rulerMarks(window.start, window.end, width)
				.filter(m => m.t > now && m.t % RESOLUTION_MS === 0)
				.map(m => ({ x: ((m.t - window.start) / span) * width - x0, level: m.level })),
		[window.start, window.end, width, now, span, x0],
	);
	if (now >= window.end || x0 >= width) return null;

	return (
		<svg
			data-testid="future-grid"
			aria-hidden="true"
			width={width - x0}
			height="100%"
			style={{ position: 'absolute', left: x0, top: 0, bottom: 0, background: 'var(--ink-0)', pointerEvents: 'none' }}
		>
			{lines.map(l => (
				<line
					key={l.x}
					x1={l.x + 0.5}
					x2={l.x + 0.5}
					y1="0"
					y2="100%"
					stroke={STROKE[l.level].color}
					strokeOpacity={STROKE[l.level].opacity}
					strokeWidth={1}
				/>
			))}
		</svg>
	);
}

export const FutureGrid = memo(FutureGridImpl);
