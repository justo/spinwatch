import type { TimelineWakeEvent } from '@spinwatch/shared';
import type { TimeScale, TimeWindow } from './timeWindow';

/** Painted diameter of a wake dot, in CSS px (matches `.ds-wake-dot`). */
export const WAKE_DOT_PX = 7;

// Two dots whose centres come within a diameter plus this gap of each other are
// one smudge on screen, so they fold into a single dot. This is what bounds the
// painted mark count by track width instead of by wake count: a 30d window over a
// noisy pool has thousands of wakes and at most width / (7 + 2) dots.
export const WAKE_GAP_PX = 2;

// One painted dot: a single wake, or every wake too close together to draw apart.
export interface WakeMark {
	key: string;
	/** Painted centre in track pixels. */
	x: number;
	/** Wakes folded into this dot, earliest first. */
	items: TimelineWakeEvent[];
}

export interface WakeMarkOpts {
	dotPx?: number;
	gapPx?: number;
}

// Window-clip the wakes and collapse pixel-adjacent ones into shared dots. Pure
// over [events, window, scale] so the density policy is unit-testable without a
// DOM and the layer can memoize it.
export function wakeMarks(
	events: TimelineWakeEvent[],
	window: TimeWindow,
	scale: TimeScale,
	{ dotPx = WAKE_DOT_PX, gapPx = WAKE_GAP_PX }: WakeMarkOpts = {},
): WakeMark[] {
	// `scale.xOf` clamps to [0, width], so an off-window wake would otherwise paint
	// a phantom dot pinned to an edge.
	const visible = events.filter(w => w.at >= window.start && w.at <= window.end).sort((a, b) => a.at - b.at);

	const marks: WakeMark[] = [];
	for (const w of visible) {
		const x = scale.xOf(w.at);
		const cur = marks[marks.length - 1];
		if (cur && x - cur.x < dotPx + gapPx) {
			cur.items.push(w);
			continue;
		}
		marks.push({ key: `wk${w.at}`, x, items: [w] });
	}
	return marks;
}
