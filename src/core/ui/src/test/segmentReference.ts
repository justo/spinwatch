// The segment implementations #463 replaced, kept verbatim as the oracle the
// column versions are tested against. Test-only: nothing in src/ imports this.
import { POWER_STATE_BY_KEY, UNKNOWN_STATE, UNSUPPORTED_STATE, isUnreadable, isUnsupported } from '@spinwatch/shared';
import type { TimelinePowerState, TimelineSegment } from '@spinwatch/shared';
import type { DiskState, Coverage } from '../api';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';
import { rawToTimelineState } from '@spinwatch/shared';
function closeAtAbsence(raw: TimelineSegment[], absentSince: number): void {
	const tail = raw[raw.length - 1];
	if (!tail || tail.endedAt !== null) return;
	const at = Math.max(absentSince, tail.startedAt);
	tail.endedAt = at;
	raw.push({ startedAt: at, endedAt: null, state: UNKNOWN_STATE });
}
export function buildSegments(
	states: DiskState[],
	coverage: Coverage[],
	now: number,
	absentSince?: number | null,
): TimelineSegment[] {
	if (states.length === 0) return [];
	const ordered = [...states].sort((a, b) => a.recorded_at - b.recorded_at);
	const raw: TimelineSegment[] = ordered.map((s, i) => ({
		startedAt: s.recorded_at * 1000,
		endedAt: i + 1 < ordered.length ? ordered[i + 1].recorded_at * 1000 : null,
		state: rawToTimelineState(s.raw_state),
	}));

	if (absentSince != null) closeAtAbsence(raw, absentSince);

	if (coverage.length === 0) return raw;

	// Covered intervals in ms; anything in [first.start, now] not covered → unknown.
	const covered = [...coverage]
		.map(c => ({ s: c.started_at * 1000, e: c.effective_end * 1000 }))
		.sort((a, b) => a.s - b.s);

	const out: TimelineSegment[] = [];
	const clip = (seg: TimelineSegment) => {
		const segEnd = seg.endedAt ?? now;
		let cursor = seg.startedAt;
		for (const c of covered) {
			if (c.e <= cursor || c.s >= segEnd) continue;
			if (c.s > cursor) out.push({ startedAt: cursor, endedAt: c.s, state: UNKNOWN_STATE });
			const a = Math.max(cursor, c.s),
				b = Math.min(segEnd, c.e);
			out.push({ startedAt: a, endedAt: seg.endedAt === null && b === segEnd ? null : b, state: seg.state });
			cursor = b;
		}
		if (cursor < segEnd) out.push({ startedAt: cursor, endedAt: seg.endedAt, state: UNKNOWN_STATE });
	};
	raw.forEach(clip);
	return out;
}
export function appendLiveSegment(
	segments: TimelineSegment[],
	at: number,
	state: TimelinePowerState,
): TimelineSegment[] {
	// An event older than everything we hold says nothing about the tail — splicing
	// it in would truncate the whole list down to one open segment.
	if (segments.length > 0 && at <= segments[0].startedAt) return segments;

	const kept: TimelineSegment[] = [];
	for (const s of segments) {
		if (s.startedAt >= at) continue;
		kept.push(s.endedAt === null || s.endedAt > at ? { ...s, endedAt: at } : s);
	}

	// Same state continuing (a re-report, or a transition we already folded in):
	// re-open the tail rather than splitting one band into two identical ones.
	const last = kept[kept.length - 1];
	if (last && last.state === state) {
		kept[kept.length - 1] = { ...last, endedAt: null };
		return kept;
	}

	kept.push({ startedAt: at, endedAt: null, state });
	return kept;
}
const order = (s: TimelinePowerState): number => POWER_STATE_BY_KEY[s]?.order ?? 0;

// The state of one member at instant `t` (epoch ms), or null if the member has no
// segment covering it (history starts later, or a gap). An ongoing segment
// (endedAt null) extends through now.
export function segmentAt(segments: TimelineSegment[], t: number, now: number): TimelineSegment | null {
	for (const s of segments) {
		const end = s.endedAt ?? now + 1;
		if (t >= s.startedAt && t < end) return s;
	}
	return null;
}

export function stateAt(segments: TimelineSegment[], t: number, now: number): TimelinePowerState | null {
	return segmentAt(segments, t, now)?.state ?? null;
}

export interface PoolMember {
	segments: TimelineSegment[];
}

// Fold member segment lists into one pool segment list. Walks every distinct
// boundary across members; each interval takes the highest-priority member state
// at its midpoint (a missing member reads as `unknown`, so it only wins when no
// member has evidence). Consecutive same-state runs are merged, and a run that
// reaches `now` is left ongoing (endedAt null) to match live single-drive series.
export function aggregatePoolSegments(members: PoolMember[], now: number): TimelineSegment[] {
	// The fold runs to the members' own horizon, NOT to `now`. The two are not the
	// same instant: a member segment is clipped at the server's coverage end, while
	// `now` is the browser clock the marker sits at, and the gap between them is
	// real (heartbeat lag, clock skew). Truncating the bounds at `now` clipped the
	// pool band short of the very per-disk rows it summarises — and when every
	// member's data ran past `now`, dropped the band entirely.
	let horizon = now;
	for (const m of members) {
		for (const s of m.segments) {
			if (s.endedAt !== null && s.endedAt > horizon) horizon = s.endedAt;
			if (s.startedAt > horizon) horizon = s.startedAt;
		}
	}

	const bounds = new Set<number>();
	for (const m of members) {
		for (const s of m.segments) {
			bounds.add(s.startedAt);
			bounds.add(s.endedAt ?? horizon);
		}
	}
	const sorted = [...bounds].filter(t => t <= horizon).sort((a, b) => a - b);

	const raw: TimelineSegment[] = [];
	for (let i = 0; i < sorted.length - 1; i++) {
		const a = sorted[i];
		const b = sorted[i + 1];
		if (b <= a) continue;
		const mid = (a + b) / 2;
		let best: TimelinePowerState = UNKNOWN_STATE;
		let bestPr = -1;
		let anyUnsupported = false;
		for (const m of members) {
			const st = stateAt(m.segments, mid, horizon) ?? UNKNOWN_STATE;
			if (st === UNSUPPORTED_STATE) anyUnsupported = true;
			const pr = order(st);
			if (pr > bestPr) {
				bestPr = pr;
				best = st;
			}
		}
		// A member whose state is never read could be spinning, so the pool cannot be called asleep (#356).
		if (anyUnsupported && POWER_STATE_BY_KEY[best]?.asleep) best = UNSUPPORTED_STATE;
		raw.push({ startedAt: a, endedAt: b, state: best });
	}

	const merged: TimelineSegment[] = [];
	for (const seg of raw) {
		const last = merged[merged.length - 1];
		if (last && last.state === seg.state) last.endedAt = seg.endedAt;
		else merged.push({ ...seg });
	}
	const tail = merged[merged.length - 1];
	if (tail && (tail.endedAt ?? 0) >= horizon - 1000) tail.endedAt = null;
	return merged;
}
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
export const isAsleep = (s: TimelinePowerState): boolean => POWER_STATE_BY_KEY[s]?.asleep === true;
// No evidence of a power level: not watching, could not tell (#204), or never asked (#356).
export const isUnevidenced = (s: TimelinePowerState): boolean =>
	s === UNKNOWN_STATE || isUnreadable(s) || isUnsupported(s);
// "Awake" = a *known*, non-asleep state. Unevidenced states are excluded: counting
// them as awake would be the same guess as asleep, in the other direction.
export const isAwake = (s: TimelinePowerState): boolean =>
	!isUnevidenced(s) && POWER_STATE_BY_KEY[s] !== undefined && !isAsleep(s);

export interface WindowStats {
	asleepPct: number | null; // % of *evidenced* time spent asleep (unknown excluded); null while an unsupported drive is in the window
	wakes: number; // awake runs whose last evidenced state before them was asleep
}

// Clips segments to the window (ongoing → now). asleep% excludes UNKNOWN from
// the denominator: there is no evidence during downtime, so it must not dilute
// the ratio.
export function windowStats(segments: TimelineSegment[], window: TimeWindow, now: number): WindowStats {
	const { start, end } = window;
	const ordered = [...segments].sort((a, b) => a.startedAt - b.startedAt);
	let asleepMs = 0;
	let unknownMs = 0;
	let unsupported = false;
	let wakes = 0;
	// Looks back past unevidenced states, and before the window: a run already
	// awake when the window opens, or resumed after a restart, is not a wake.
	let lastEvidenced: TimelinePowerState | null = null;
	for (const s of ordered) {
		const e = s.endedAt ?? now;
		const a = Math.max(s.startedAt, start);
		const b = Math.min(e, end);
		const evidenced = !isUnevidenced(s.state);
		if (b > a && isAwake(s.state) && lastEvidenced !== null && isAsleep(lastEvidenced) && s.startedAt >= start) wakes++;
		if (evidenced) lastEvidenced = s.state;
		if (b <= a) continue;
		const dur = b - a;
		if (isAsleep(s.state)) asleepMs += dur;
		// Unevidenced time leaves the denominator, same as no-data. #204 proposed
		// counting UNREADABLE as evidenced, but asleep% is asleep time over
		// *evidenced* time, and an unreadable stretch is not evidence the drive was
		// awake — including it would silently assert "not asleep" from a
		// non-observation, which is the guess this change exists to remove.
		if (!evidenced) unknownMs += dur;
		if (s.state === 'unsupported') unsupported = true;
	}
	// A drive whose state is never read could have been spinning, so no share can be claimed (#356).
	if (unsupported) return { asleepPct: null, wakes };
	const denom = Math.max(1, end - start - unknownMs);
	return { asleepPct: Math.round((asleepMs / denom) * 100), wakes };
}

// Weighted by evidenced time, UNKNOWN excluded as in windowStats. Null when the
// window holds no evidence at all.
export function fleetAsleepPct(lists: TimelineSegment[][], window: TimeWindow, now: number): number | null {
	const { start, end } = window;
	let asleepMs = 0;
	let evidencedMs = 0;
	for (const segments of lists) {
		for (const s of segments) {
			// Same exclusion as windowStats: unevidenced time is not awake time.
			if (isUnevidenced(s.state)) continue;
			const e = s.endedAt ?? now;
			const a = Math.max(s.startedAt, start);
			const b = Math.min(e, end);
			if (b <= a) continue;
			evidencedMs += b - a;
			if (isAsleep(s.state)) asleepMs += b - a;
		}
	}
	return evidencedMs === 0 ? null : Math.round((asleepMs / evidencedMs) * 100);
}
