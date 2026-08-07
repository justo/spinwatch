// Pool-level aggregation for PoolTimelinePanel (#13): fold the member disks'
// per-drive power segments into one synthetic "pool" segment list, so the refined
// power/activity/process tracks (which only read a flat segment list) paint a
// whole-pool rollup unchanged. Ported from the design exploration's buildPool.
//
// The rule: the pool is as awake as its most-awake member at any instant, and only
// "no data" when *every* member is. Priority comes from POWER_STATES.order (the
// upstream source of truth — active 4 … unknown 0), never a hardcoded ranking, so
// a new state level slots in without touching this file.
import { POWER_STATE_BY_KEY, UNKNOWN_STATE } from '@spinwatch/shared';
import type { TimelinePowerState, TimelineSegment, TimelineWakeEvent } from '@spinwatch/shared';

const order = (s: TimelinePowerState): number => POWER_STATE_BY_KEY[s]?.order ?? 0;

// The state of one member at instant `t` (epoch ms), or null if the member has no
// segment covering it (history starts later, or a gap). An ongoing segment
// (endedAt null) extends through now.
export function stateAt(segments: TimelineSegment[], t: number, now: number): TimelinePowerState | null {
	for (const s of segments) {
		const end = s.endedAt ?? now + 1;
		if (t >= s.startedAt && t < end) return s.state;
	}
	return null;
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
		for (const m of members) {
			const st = stateAt(m.segments, mid, horizon) ?? UNKNOWN_STATE;
			const pr = order(st);
			if (pr > bestPr) {
				bestPr = pr;
				best = st;
			}
		}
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

// Union the member disks' wake markers for the pool aggregate power track. Pool
// wakes (#23) are recorded per member, so the same wake can appear on several
// disks; dedupe on (at, waker) keeping the highest confidence.
const CONF_RANK: Record<TimelineWakeEvent['confidence'], number> = { high: 3, medium: 2, low: 1 };
export function aggregatePoolWakes(wakeLists: TimelineWakeEvent[][]): TimelineWakeEvent[] {
	const byKey = new Map<string, TimelineWakeEvent>();
	for (const list of wakeLists) {
		for (const w of list) {
			const key = `${w.at}|${w.waker}`;
			const prev = byKey.get(key);
			if (!prev || CONF_RANK[w.confidence] > CONF_RANK[prev.confidence]) byKey.set(key, w);
		}
	}
	return [...byKey.values()].sort((a, b) => a.at - b.at);
}
