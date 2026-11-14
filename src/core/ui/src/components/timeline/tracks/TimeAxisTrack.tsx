import { useMemo } from 'react';
import { axisTicks, chooseStep, DAY } from '../lib/timeWindow';
import { fmtClock, fmtDay } from '../lib/format';
import { useTimeFormat } from '../../../hooks/useTimeFormat';
import type { TrackRenderProps } from './TrackDefinition';

export const TIME_AXIS_HEIGHT = 22;

// Always-visible scale track. Ticks come from the shared axisTicks (the source of
// truth for positions + major flags); the component only formats the labels: a
// clock at sub-day steps (with a day sub-label at local midnight) or a date above.
function TimeAxisTrackImpl({ scale, window, now }: TrackRenderProps<null>) {
	const { hour12 } = useTimeFormat();
	const { start, end } = window;
	const span = end - start;
	const target = Math.max(4, Math.round(scale.width / 110));
	const ticks = useMemo(() => axisTicks(start, end, target), [start, end, target]);
	const subDay = chooseStep(span, target) < DAY;
	const xOf = (t: number) => ((t - start) / span) * scale.width;
	const nowX = xOf(now);
	const showNow = nowX >= 0 && nowX <= scale.width;

	return (
		<div style={{ position: 'relative', width: scale.width, height: TIME_AXIS_HEIGHT }}>
			{ticks.map((tk, i) => {
				const x = xOf(tk.t);
				if (x < 0 || x > scale.width) return null;
				if (showNow && x > nowX - 60 && x < nowX + 20) return null;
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
								height: tk.major ? 6 : 4,
								background: tk.major ? 'var(--ink-4)' : 'var(--ink-3)',
							}}
						/>
						<div
							style={{
								position: 'absolute',
								top: 7,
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
			{showNow && (
				<span
					data-testid="axis-now"
					style={{
						position: 'absolute',
						left: nowX,
						top: 7,
						transform: 'translateX(-100%)',
						fontFamily: 'var(--font-mono)',
						fontSize: 9,
						fontWeight: 500,
						color: 'var(--fg-1)',
						letterSpacing: '0.08em',
						whiteSpace: 'nowrap',
					}}
				>
					NOW
				</span>
			)}
		</div>
	);
}

export const TimeAxisTrack = TimeAxisTrackImpl;
