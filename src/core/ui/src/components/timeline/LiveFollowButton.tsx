import type { TimeWindow } from './lib/timeWindow';
import { isAtLive } from './hooks/useGroupWindow';
import { ArrowIcon } from '../ui/ArrowIcon';

export interface LiveFollowButtonProps {
	follow: boolean;
	window: TimeWindow;
	now: number;
	onToggle: () => void;
}

// The live control (#188). Off: a jump to now that also starts following, with an
// arrow pointing at the live edge when it is off-window. On: a lit chip with a
// pulsing dot, which a click (or any pan/zoom) turns off.
export function LiveFollowButton({ follow, window, now, onToggle }: LiveFollowButtonProps) {
	const glyph = follow
		? 'pulse'
		: isAtLive(window, now) || (now >= window.start && now <= window.end)
			? 'dot'
			: now > window.end
				? 'right'
				: 'left';
	return (
		<button
			type="button"
			className="dtp-chip dtp-live"
			data-testid="live-follow"
			data-on={follow ? '' : undefined}
			aria-pressed={follow}
			onClick={onToggle}
			title={follow ? 'Following live time — click to stop' : 'Jump to now and follow live time'}
		>
			{glyph === 'pulse' || glyph === 'dot' ? (
				<span aria-hidden className="dtp-live__dot" data-pulse={glyph === 'pulse' ? '' : undefined} />
			) : (
				<ArrowIcon dir={glyph} size={9} />
			)}
			{follow ? 'following' : 'live'}
		</button>
	);
}
