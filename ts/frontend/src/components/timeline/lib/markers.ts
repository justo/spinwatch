import type { TimelineWakeEvent } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

export interface MarkerColumn {
	/** Left edge of the column in track pixels. */
	x: number;
	/** Wakes that landed in this column. */
	count: number;
	/** Highest confidence in the column — drives the spike's opacity. */
	confidence: TimelineWakeEvent['confidence'];
	/** Wakers in the column, busiest first, for the tooltip. */
	wakers: string[];
}

const RANK: Record<TimelineWakeEvent['confidence'], number> = { low: 0, medium: 1, high: 2 };

// Bucket wake events into `colPx`-wide columns, the same way `quantizeBands`
// rasterizes power states: at a 30-day zoom a busy fleet stacks hundreds of 2px
// spikes into a solid bar that reads as "always waking" and costs a DOM node each.
// One column per bucket bounds both the paint and the node count by width, and the
// surviving count is what actually carries the density.
export function quantizeMarkers(
	events: TimelineWakeEvent[],
	window: TimeWindow,
	width: number,
	colPx = 3,
): MarkerColumn[] {
	const w = Math.max(1, Math.floor(width));
	const span = window.end - window.start;
	if (span <= 0) return [];
	const cols = Math.max(1, Math.floor(w / colPx));
	const colW = w / cols;

	const buckets = new Map<number, { count: number; confidence: TimelineWakeEvent['confidence']; wakers: string[] }>();
	for (const e of events) {
		if (e.at < window.start || e.at > window.end) continue;
		const c = Math.min(cols - 1, Math.floor(((e.at - window.start) / span) * cols));
		const b = buckets.get(c);
		if (!b) {
			buckets.set(c, { count: 1, confidence: e.confidence, wakers: [e.waker] });
			continue;
		}
		b.count++;
		if (RANK[e.confidence] > RANK[b.confidence]) b.confidence = e.confidence;
		if (!b.wakers.includes(e.waker)) b.wakers.push(e.waker);
	}

	return [...buckets.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([c, b]) => ({ x: c * colW, count: b.count, confidence: b.confidence, wakers: b.wakers }));
}
