import { fmtDateTime, spanLabel } from './lib/format';
import { MIN_SPAN } from './lib/timeWindow';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import type { TimeWindow } from './lib/timeWindow';
import { isAtLive } from './hooks/useGroupWindow';
import { LiveFollowButton } from './LiveFollowButton';
import { ArrowIcon } from '../ui/ArrowIcon';

export interface TimelineRangeStripProps {
	window: TimeWindow;
	now: number; // epoch ms
	follow: boolean;
	onToggleFollow: () => void;
}

// Range strip: window bounds + span on the left; on the right a HISTORY badge when
// the window trails the present, and the live/follow control.
export function TimelineRangeStrip({ window, now, follow, onToggleFollow }: TimelineRangeStripProps) {
	const { hour12 } = useTimeFormat();
	const atLive = follow || isAtLive(window, now);
	const isHistory = !atLive && window.end < now;

	return (
		<div className="dtp-rangestrip">
			<span style={{ letterSpacing: '0.02em' }}>
				{fmtDateTime(window.start, hour12)}{' '}
				<span style={{ color: 'var(--ink-4)' }}>
					<ArrowIcon size={9} />
				</span>{' '}
				{atLive ? <b className="dtp-rangestrip__now">now</b> : fmtDateTime(window.end, hour12)}
			</span>
			<span style={{ color: 'var(--ink-4)' }}>·</span>
			<span>{spanLabel(window.end - window.start)} window</span>
			<MaxZoomBadge span={window.end - window.start} />
			<div className="dtp-rangestrip__right">
				{isHistory && (
					<span
						data-testid="history-badge"
						style={{
							color: 'var(--warn)',
							fontSize: 8.5,
							letterSpacing: '0.1em',
							textTransform: 'uppercase',
							border: '1px solid color-mix(in oklab, var(--warn) 35%, var(--ink-3))',
							borderRadius: 2,
							padding: '1px 6px',
						}}
					>
						history
					</span>
				)}
				<LiveFollowButton follow={follow} window={window} now={now} onToggle={onToggleFollow} />
			</div>
		</div>
	);
}

export function MaxZoomBadge({ span }: { span: number }) {
	if (span > MIN_SPAN * 1.01) return null;
	return (
		<span
			data-testid="max-zoom"
			title="Fully zoomed in. Data is recorded in 1-minute intervals, so each block is one interval and nothing finer exists."
			style={{
				border: '1px solid var(--ink-3)',
				borderRadius: 2,
				padding: '0 5px',
				fontSize: 9,
				letterSpacing: '0.08em',
				color: 'var(--fg-2)',
			}}
		>
			MAX ZOOM · 1 MIN RESOLUTION
		</span>
	);
}
