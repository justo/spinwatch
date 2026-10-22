import { POWER_STATE_BY_KEY, UNKNOWN_STATE, isUnreadable, isUnsupported } from '@spinwatch/shared';
import type { TimelineSegment, TimelinePowerState } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

export interface Band {
	x: number;
	w: number;
	state: TimelinePowerState;
}

// "Awake" = a known, non-asleep state: not no-data, unreadable or unsupported. Defined
// here rather than imported from the palette so `lib/` stays a leaf that never
// reaches up into `tracks/`.
const isAwakeState = (s: TimelinePowerState): boolean =>
	s !== UNKNOWN_STATE &&
	!isUnreadable(s) &&
	!isUnsupported(s) &&
	POWER_STATE_BY_KEY[s] !== undefined &&
	POWER_STATE_BY_KEY[s].asleep !== true;

// Rasterize to integer pixel columns and run-length-encode, so the band count is
// bounded by width (not data density) — a busy disk costs the same as a quiet one.
// Pure, so the quantization is unit-tested without a DOM.
//
// Two passes. The first point-samples each column at its midpoint, which is what
// bounds the cost. The second rescues transitions narrower than one column: a
// segment shorter than a pixel usually contains no midpoint, so sampling alone
// drops it outright, and at a 7d/30d zoom that silently erases real spin-ups —
// the very events this tool exists to surface. Anything too short to be sampled
// is promoted to exactly one column, so a transition can never vanish. The cost
// is that sub-pixel events are drawn wider than life, which slightly over-states
// awake time at coarse zooms; the header's asleep% is computed from the segments
// themselves (`windowStats`), so the number stays exact either way. Over-drawing
// a spin-up is the safe direction for a tool whose job is catching them.
export function quantizeBands(segments: TimelineSegment[], window: TimeWindow, width: number, now: number): Band[] {
	const w = Math.max(1, Math.floor(width));
	const { start, end } = window;
	const span = end - start;
	if (span <= 0) return [];

	const stateAtCol = (c: number): TimelinePowerState => {
		const t = start + ((c + 0.5) / w) * span;
		for (const s of segments) {
			const e = s.endedAt ?? now;
			if (t >= s.startedAt && t < e) return s.state;
		}
		return UNKNOWN_STATE;
	};

	const cols: TimelinePowerState[] = new Array(w);
	for (let c = 0; c < w; c++) cols[c] = stateAtCol(c);

	// An interval of length >= 1 always contains some column midpoint (c + 0.5), so
	// it survived the sampling pass and needs no rescue. Only narrower ones can be
	// lost, and there are at most as many of those as there are segments.
	for (const s of segments) {
		const e = s.endedAt ?? now;
		if (e <= start || s.startedAt >= end) continue;
		const x0 = ((Math.max(s.startedAt, start) - start) / span) * w;
		const x1 = ((Math.min(e, end) - start) / span) * w;
		if (x1 - x0 >= 1) continue;

		const c = Math.min(w - 1, Math.max(0, Math.floor((x0 + x1) / 2)));
		if (cols[c] === s.state) continue;
		// When two rescued segments compete for one column, the awake one wins:
		// losing a spin-up is a reporting failure, losing a moment of sleep is not.
		if (isAwakeState(cols[c]) && !isAwakeState(s.state)) continue;
		cols[c] = s.state;
	}

	const bands: Band[] = [];
	let runStart = 0;
	let runState = cols[0];
	for (let c = 1; c < w; c++) {
		if (cols[c] !== runState) {
			bands.push({ x: runStart, w: c - runStart, state: runState });
			runStart = c;
			runState = cols[c];
		}
	}
	bands.push({ x: runStart, w: w - runStart, state: runState });
	return bands;
}
