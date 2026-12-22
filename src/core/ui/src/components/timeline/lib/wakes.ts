import type { TimelineWake } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

// The recorded wakes over `range` (ms). An open end means through now, kept current by the live stream.
export interface HeldWakes {
	range: TimeWindow;
	events: readonly TimelineWake[];
}

// Null when the held wakes do not cover the window: not known is never 0.
export function countWakes(
	held: HeldWakes | null,
	window: TimeWindow,
	mine: (wake: TimelineWake) => boolean,
): number | null {
	if (!held || window.start < held.range.start || window.end > held.range.end) return null;
	let count = 0;
	for (const w of held.events) {
		const at = w.woken_at * 1000;
		if (at >= window.start && at < window.end && mine(w)) count++;
	}
	return count;
}

// A drive that joins a wake late arrives as the same event with more members.
export function upsertWake(events: readonly TimelineWake[], wake: TimelineWake): TimelineWake[] {
	const held = events.find(e => e.id === wake.id);
	if (!held) return [...events, wake];
	const merged = { ...held, disk_ids: [...new Set([...held.disk_ids, ...wake.disk_ids])] };
	return events.map(e => (e === held ? merged : e));
}
