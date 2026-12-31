// When one drive was first read in standby, how long it had been idle by then, and
// whether that repeats. Pure; `earlyStandby.ts` loads the evidence and words it.

import { PLATTER_BUCKET_SECONDS as MINUTE } from '../db/queries/platterIo';
import type { RecordedMinute, StateReading } from '../db/queries/standbyEvidence';
import { type Gap, type Interval, scanQuietStretches } from './quietStretch';

// Each list is sorted; `states` is led by the reading in force at the window start.
export type History = { minutes: RecordedMinute[]; states: StateReading[]; observed: Interval[] };

export type Unresolved = Gap | 'truncated' | 'no_io_anchor' | 'io_in_standby_minute';

type Base = { at: number; raw: string };
// `anchor` starts the last minute that moved data. `idle` bounds the time from its I/O to standby.
export type Measured = Base & { anchor: number; idle: { min: number; max: number } };
export type Onset = Measured | (Base & { unresolved: Unresolved[] });

export const isMeasured = (o: Onset): o is Measured => 'idle' in o;

const AWAKE = new Set(['spinning', 'low_power']);

// Index of the last item whose `key` is at or before `t`, or -1.
export function lastAtOrBefore<T>(xs: T[], t: number, key: (x: T) => number): number {
	let lo = 0;
	let hi = xs.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (key(xs[mid]!) <= t) lo = mid + 1;
		else hi = mid;
	}
	return lo - 1;
}

type Before = { sleptAt: number; wokeAt: number };

// Every awake-to-standby change in the window, once each. `states` may start before it.
export function observeOnsets(h: History, window: Interval, pollSeconds: number): Onset[] {
	const out: Onset[] = [];
	let known: 'awake' | 'asleep' | null = null;
	const before: Before = { sleptAt: Number.NEGATIVE_INFINITY, wokeAt: Number.NEGATIVE_INFINITY };
	for (const r of h.states) {
		if (r.at >= window.to) break;
		if (AWAKE.has(r.tier)) {
			if (known !== 'awake') before.wokeAt = r.at;
			known = 'awake';
		}
		if (r.tier !== 'sleep') continue;
		if (r.at >= window.from && known !== 'asleep') {
			out.push(
				known === null ? { at: r.at, raw: r.raw, unresolved: ['truncated'] } : measure(h, r, before, pollSeconds),
			);
		}
		known = 'asleep';
		before.sleptAt = r.at;
	}
	return out;
}

function measure(h: History, r: StateReading, before: Before, pollSeconds: number): Onset {
	const unresolved = (...why: Unresolved[]): Onset => ({ at: r.at, raw: r.raw, unresolved: why });
	const { minutes } = h;
	const here = lastAtOrBefore(minutes, r.at, m => m.from);
	const during = here >= 0 && r.at < minutes[here]!.to ? minutes[here]! : null;
	// I/O in the standby minute may have come after the reading, as a wake.
	if (during?.transfer) return unresolved('io_in_standby_minute');

	// Busy time and a wake may each have restarted the timer, so they lower the lower bound only.
	let lastActivity = during?.activity === 'io' ? r.at : before.wokeAt;
	let a = lastAtOrBefore(minutes, r.at, m => m.to);
	while (a >= 0 && minutes[a]!.to > before.sleptAt && !minutes[a]!.transfer) {
		if (minutes[a]!.activity === 'io') lastActivity = Math.max(lastActivity, minutes[a]!.to);
		a--;
	}
	const anchor = minutes[a];
	if (!anchor || anchor.to <= before.sleptAt) return unresolved('no_io_anchor');

	const gaps = gapsBetween(h, a, here, r.at);
	if (gaps.length > 0) return unresolved(...gaps);
	// One span covers it all, so the previous poll was at most an interval plus a minute earlier.
	const lastAwake = r.at - pollSeconds - MINUTE;
	const min = Math.max(0, lastAwake - Math.max(lastActivity, anchor.to));
	return { at: r.at, raw: r.raw, anchor: anchor.from, idle: { min, max: r.at - anchor.from } };
}

// What was not measured from the anchor minute through the whole standby minute.
function gapsBetween({ minutes, states, observed }: History, a: number, here: number, at: number): Gap[] {
	const anchor = minutes[a]!;
	const last = minutes[here]!;
	const gaps = new Set<Gap>();

	const end = Math.max(last.to, Math.floor(at / MINUTE) * MINUTE + MINUTE);
	const span = observed[lastAtOrBefore(observed, anchor.from, o => o.from)];
	if (!span || span.to < end) gaps.add('unobserved');

	if (at >= last.to) gaps.add('unsampled');
	for (let i = a + 1; i <= here; i++) {
		if (minutes[i]!.activity === 'reset') gaps.add('reset');
		if (minutes[i]!.from !== minutes[i - 1]!.to) gaps.add('unsampled');
	}

	// Starts at the reading in force during the anchor minute.
	const carried = lastAtOrBefore(states, anchor.from, s => s.at);
	if (carried < 0) gaps.add('state_unknown');
	for (let i = Math.max(0, carried); i < states.length && states[i]!.at < at; i++) {
		if (states[i]!.tier !== 'sleep' && !AWAKE.has(states[i]!.tier)) gaps.add('state_unknown');
	}
	return [...gaps].sort();
}

// Tolerances, not measured firmware limits.
export const MARGIN_SECONDS = 300;
export const MIN_REPEATS = 5;
const MIN_SHARE = 0.8;

export const holds = (fitting: number, outOf: number) => fitting >= MIN_REPEATS && fitting / outOf >= MIN_SHARE;

// The point inside the most ranges, ends included; the lowest such range end on a tie.
export function agreement(ranges: { min: number; max: number }[]): { at: number; count: number } {
	const starts = ranges.map(r => r.min).sort((a, b) => a - b);
	const ends = ranges.map(r => r.max).sort((a, b) => a - b);
	let best = { at: 0, count: 0 };
	let opened = 0;
	ends.forEach((at, closed) => {
		while (opened < starts.length && starts[opened]! <= at) opened++;
		if (opened - closed > best.count) best = { at, count: opened - closed };
	});
	return best;
}

// A range wider than the margin would agree with almost anything, so it never counts as fitting.
export function fitTo(early: Measured[]): { at: number; onsets: Measured[] } {
	const narrow = early.filter(o => o.idle.max - o.idle.min <= MARGIN_SECONDS);
	const { at } = agreement(narrow.map(o => o.idle));
	return { at, onsets: narrow.filter(o => o.idle.min <= at && at <= o.idle.max) };
}

// How many idle periods were measured quiet and awake past the limit. One runs from a transfer or a
// standby reading to the next and counts once, however many pieces gaps cut it into. Those `compared` are skipped.
export function countLongerPeriods(h: History, window: Interval, limit: number, compared: Measured[]): number {
	const starts = [
		...h.minutes.filter(m => m.transfer).map(m => m.from),
		...h.states.filter(s => s.tier === 'sleep').map(s => s.at),
	].sort((a, b) => a - b);
	const periodOf = (t: number) => lastAtOrBefore(starts, t, x => x);
	const longer = scanQuietStretches({ window, ...h }).stretches.filter(s => s.seconds > limit);
	const periods = new Set(longer.map(s => periodOf(s.from)));
	for (const o of compared) periods.delete(periodOf(o.anchor));
	return periods.size;
}

// Below this, standby came early whatever happened inside the sampled minutes.
export function earlyBar(timerSeconds: number): number {
	return timerSeconds - Math.max(timerSeconds / 3, MARGIN_SECONDS);
}

export type Pattern =
	| 'repeated_early'
	| 'regular_onsets_only'
	| 'some_early'
	| 'undecided'
	| 'none_early'
	| 'nothing_compared';

export type StandbyTiming = {
	pattern: Pattern;
	compared: number;
	early: number;
	late: number;
	undecided: number;
	// Early standbys whose idle times agree, and the span of those times.
	fitting: number;
	// Early, but with a range too wide to fit any pattern, as slow polls or busy time leave it.
	loose: number;
	typical: Interval | null;
	lastFit: number | null;
	// The newest timed standby still fits, so the pattern has not since been broken.
	current: boolean;
	// Idle periods past `longerThan`, where this timing would have predicted standby.
	longerThan: number;
	longer: number;
};

// An ATA standby timer cannot produce SLEEP, and STANDBY_Y has a timer of its own.
export const fromStandbyTimer = (o: Base) => o.raw === 'STANDBY' || o.raw === 'STANDBY_Z';

// `window` must lie wholly under the timer in `timerSeconds`, and `onsets` be ones it could cause.
export function judgeTiming(onsets: Onset[], timerSeconds: number, h: History, window: Interval): StandbyTiming {
	// The whole idle period must fall under this timer, not just its end.
	const compared = onsets.filter(isMeasured).filter(o => o.anchor >= window.from);
	const bar = earlyBar(timerSeconds);
	const early = compared.filter(o => o.idle.max < bar);
	const late = compared.filter(o => o.idle.min >= bar).length;
	const fit = fitTo(early);
	const fitting = fit.onsets.length;
	const out: StandbyTiming = {
		pattern: 'some_early',
		compared: compared.length,
		early: early.length,
		late,
		undecided: compared.length - early.length - late,
		fitting,
		loose: early.filter(o => o.idle.max - o.idle.min > MARGIN_SECONDS).length,
		typical: null,
		lastFit: null,
		current: false,
		longerThan: fit.at + MARGIN_SECONDS,
		longer: 0,
	};
	if (compared.length === 0) return { ...out, pattern: 'nothing_compared' };
	if (early.length === 0) return { ...out, pattern: late > 0 ? 'none_early' : 'undecided' };
	if (!holds(fitting, compared.length)) return out;

	const typical = {
		from: Math.min(...fit.onsets.map(o => o.idle.min)),
		to: Math.max(...fit.onsets.map(o => o.idle.max)),
	};
	// Fitting ranges are at most a margin wide, which already covers one poll of slack here.
	const longer = countLongerPeriods(h, window, out.longerThan, compared);
	const pattern = fitting * 2 > compared.length + longer ? 'repeated_early' : 'regular_onsets_only';
	const lastFit = fit.onsets[fitting - 1]!.at;
	return { ...out, pattern, typical, lastFit, current: lastFit === compared.at(-1)!.at, longer };
}
