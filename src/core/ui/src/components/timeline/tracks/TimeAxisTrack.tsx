import { useMemo } from 'react';
import { axisTarget, axisTicks, chooseStep, DAY, RESOLUTION_MS, rulerMarks } from '../lib/timeWindow';
import { fmtClock, fmtDay } from '../lib/format';
import { useTimeFormat } from '../../../hooks/useTimeFormat';
import type { TrackRenderProps } from './TrackDefinition';

export const TIME_AXIS_HEIGHT = 24;

// Always-visible scale track. Ticks come from the shared axisTicks (the source of
// truth for positions + major flags); the component only formats the labels: a
// clock at sub-day steps (with a day sub-label at local midnight) or a date above.
function TimeAxisTrackImpl({ scale, window }: TrackRenderProps<null>) {
	const { hour12 } = useTimeFormat();
	const { start, end } = window;
	const span = end - start;
	const target = axisTarget(scale.width);
	const ticks = useMemo(() => axisTicks(start, end, target), [start, end, target]);
	const subDay = chooseStep(span, target) < DAY;
	const xOf = (t: number) => ((t - start) / span) * scale.width;
	const pxPerMs = scale.width / span;
	const showCells = RESOLUTION_MS * pxPerMs >= 12;
	const ruler = useMemo(
		() =>
			rulerMarks(start, end, scale.width)
				.filter(m => m.level > 0)
				.map(m => ({ x: ((m.t - start) / span) * scale.width, h: m.level === 1 ? 5 : 3 })),
		[start, end, span, scale.width],
	);

	const cells = useMemo(() => {
		if (!showCells) return [];
		const out: { x: number; w: number }[] = [];
		for (let t = Math.floor(start / RESOLUTION_MS) * RESOLUTION_MS; t < end; t += RESOLUTION_MS) {
			if ((t / RESOLUTION_MS) % 2 !== 0) continue;
			const a = Math.max(0, ((t - start) / span) * scale.width);
			const b = Math.min(scale.width, ((t + RESOLUTION_MS - start) / span) * scale.width);
			if (b > a) out.push({ x: a, w: b - a });
		}
		return out;
	}, [showCells, start, end, span, scale.width]);

	return (
		<div style={{ position: 'relative', width: scale.width, height: TIME_AXIS_HEIGHT }}>
			<svg
				width={scale.width}
				height={8}
				style={{ position: 'absolute', left: 0, top: 0, overflow: 'visible', pointerEvents: 'none' }}
				aria-hidden="true"
			>
				{cells.map(c => (
					<rect key={c.x} x={c.x} y={0} width={c.w} height={4} fill="var(--ink-4)" opacity={0.45} />
				))}
				<line x1={0} x2={scale.width} y1={0.5} y2={0.5} stroke="var(--ink-3)" strokeWidth={1} />
				{ruler.map(r => (
					<line key={r.x} x1={r.x} x2={r.x} y1={0} y2={r.h} stroke="var(--ink-4)" strokeWidth={1} />
				))}
			</svg>
			{ticks.map((tk, i) => {
				const x = xOf(tk.t);
				if (x < 0 || x > scale.width) return null;
				const d = new Date(tk.t);
				const localMidnight = d.getHours() === 0 && d.getMinutes() === 0;
				const label = subDay ? fmtClock(tk.t, hour12) : fmtDay(tk.t);
				const sub = subDay && localMidnight ? fmtDay(tk.t) : null;
				const edge = x < 24 ? 'flex-start' : x > scale.width - 24 ? 'flex-end' : 'center';
				return (
					<div
						key={i}
						data-testid="axis-tick"
						style={{ position: 'absolute', left: x, top: 0, transform: 'translateX(-0.5px)' }}
					>
						<div
							style={{
								width: 1,
								height: tk.major ? 9 : 7,
								background: 'var(--fg-3)',
								opacity: tk.major ? 0.9 : 0.6,
							}}
						/>
						<div
							style={{
								position: 'absolute',
								top: 10,
								display: 'flex',
								flexDirection: 'column',
								alignItems: edge === 'center' ? 'center' : edge === 'flex-start' ? 'flex-start' : 'flex-end',
								transform: edge === 'center' ? 'translateX(-50%)' : edge === 'flex-end' ? 'translateX(-100%)' : 'none',
								left: edge === 'center' ? 0 : undefined,
							}}
						>
							<span
								style={{
									fontFamily: 'var(--font-mono)',
									fontSize: 9,
									color: 'var(--fg-3)',
									letterSpacing: '0.04em',
									whiteSpace: 'nowrap',
								}}
							>
								{label}
							</span>
							{sub && (
								<span
									style={{
										fontFamily: 'var(--font-mono)',
										fontSize: 8,
										color: 'var(--fg-2)',
										letterSpacing: '0.04em',
										whiteSpace: 'nowrap',
									}}
								>
									{sub}
								</span>
							)}
						</div>
					</div>
				);
			})}
		</div>
	);
}

export const TimeAxisTrack = TimeAxisTrackImpl;
