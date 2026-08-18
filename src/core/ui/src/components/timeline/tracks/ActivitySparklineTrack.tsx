import { memo, useMemo } from 'react';
import { isMaintenanceBar } from '@spinwatch/shared';
import type { TimelineBar } from '@spinwatch/shared';
import { sparkBars } from '../lib/sparkline';
import type { TrackRenderProps } from './TrackDefinition';

export const SPARKLINE_HEIGHT = 16;

// Compact IO-activity intensity row. Base geometry only: bars are memoized on
// [data, window, width] so it never re-renders on hover (design §1.1). Intensity
// is pool-grained session concurrency from `selectActivity(pool)`.
// The sparkline measures IO volume, so maintenance is excluded: a scrub has no
// read/write counts to contribute and would only flatten the curve it sits under.
function ActivitySparklineTrackImpl({ data, scale, window, now }: TrackRenderProps<TimelineBar[]>) {
	// Memoized rather than filtered inline: sparkBars is memoized on its input,
	// and a fresh array each render would defeat that.
	const sessions = useMemo(() => data.filter(d => !isMaintenanceBar(d)), [data]);
	const bars = useMemo(() => sparkBars(sessions, window, scale.width, now), [sessions, window, scale.width, now]);

	return (
		<div
			style={{
				position: 'relative',
				width: scale.width,
				height: '100%',
				background: 'var(--ink-0)',
				border: '1px solid var(--ink-3)',
				borderRadius: 2,
				overflow: 'hidden',
			}}
		>
			{bars.map((b, i) => (
				<div
					key={i}
					data-testid="spark-bar"
					style={{
						position: 'absolute',
						left: b.x,
						width: Math.max(0.6, b.w - 0.5),
						bottom: 0,
						height: `${Math.max(12, b.h * 100)}%`,
						background: 'var(--accent-dim)',
						opacity: 0.4 + 0.6 * b.h,
					}}
				/>
			))}
		</div>
	);
}

export const ActivitySparklineTrack = memo(ActivitySparklineTrackImpl);
