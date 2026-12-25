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

const DAY = 86_400;
// Tolerances, not measured firmware limits.
export const MARGIN_SECONDS = 300;
export const MIN_REPEATS = 5;
const MIN_SHARE = 0.8;
const ONE_CLOCK_TIME_SECONDS = 600;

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

// Whether nearly all of them fall within ten minutes of one time of day.
export function oneClockTime(onsets: Measured[]): boolean {
	const t = onsets.map(o => o.at % DAY).sort((a, b) => a - b);
	const wrapped = [...t, ...t.map(x => x + DAY)];
	let most = 0;
	let first = 0;
	wrapped.forEach((x, i) => {
		while (x - wrapped[first]! > ONE_CLOCK_TIME_SECONDS) first++;
		most = Math.max(most, i - first + 1);
	});
	return t.length > 0 && Math.min(most, t.length) / t.length >= MIN_SHARE;
}

export type IdlePeriods = {
	// Measured quiet and awake past the limit, at least once.
	longer: number;
	// Long enough to have been, but a gap or busy time hides whether they were.
	incomplete: number;
};

// One idle period runs from a transfer or a standby reading to the next, and is
// counted once however many pieces gaps cut it into. Periods already `compared` are skipped.
export function countIdlePeriods(h: History, window: Interval, limit: number, compared: Measured[]): IdlePeriods {
	const starts = [
		...h.minutes.filter(m => m.transfer).map(m => m.from),
		...h.states.filter(s => s.tier === 'sleep').map(s => s.at),
	].sort((a, b) => a - b);
	const periodOf = (t: number) => lastAtOrBefore(starts, t, x => x);
	const skip = new Set(compared.map(o => periodOf(o.anchor)));

	const { stretches, unresolved } = scanQuietStretches({ window, ...h });
	const periods = new Map<number, { longer: boolean; seconds: number }>();
	const add = (from: number, longer: boolean, seconds: number) => {
		const key = periodOf(from);
		if (skip.has(key)) return;
		const p = periods.get(key) ?? { longer: false, seconds: 0 };
		periods.set(key, { longer: p.longer || longer, seconds: p.seconds + seconds });
	};
	for (const u of unresolved) add(u.from, false, u.seconds);
	for (const s of stretches) {
		const run = unresolved[lastAtOrBefore(unresolved, (s.from + s.to) / 2, u => u.from)];
		const inRun = run !== undefined && (s.from + s.to) / 2 < run.to;
		add(s.from, s.seconds > limit, inRun ? 0 : s.seconds);
	}

	const out = { longer: 0, incomplete: 0 };
	for (const p of periods.values()) {
		if (p.longer) out.longer++;
		else if (p.seconds > limit) out.incomplete++;
	}
	return out;
}

// Below this, standby came early whatever happened inside the sampled minutes.
export function earlyBar(timerSeconds: number): number {
	return timerSeconds - Math.max(timerSeconds / 3, MARGIN_SECONDS);
}

export type Pattern =
	| 'repeated_early'
	| 'regular_onsets_only'
	| 'one_clock_time'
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
	typical: Interval | null;
	// The last standby that fit, the last one timed, and how many timed since the fit clearly differ.
	lastFit: number | null;
	latest: Measured | null;
	differedSince: number;
	// Idle periods past `longerThan`, where this timing would have predicted standby.
	longerThan: number;
	periods: IdlePeriods;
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
		typical: null,
		lastFit: null,
		latest: compared[compared.length - 1] ?? null,
		differedSince: 0,
		longerThan: fit.at + MARGIN_SECONDS,
		periods: { longer: 0, incomplete: 0 },
	};
	if (compared.length === 0) return { ...out, pattern: 'nothing_compared' };
	if (early.length === 0) return { ...out, pattern: late > 0 ? 'none_early' : 'undecided' };
	if (!holds(fitting, compared.length)) return out;

	const typical = {
		from: Math.min(...fit.onsets.map(o => o.idle.min)),
		to: Math.max(...fit.onsets.map(o => o.idle.max)),
	};
	const lastFit = fit.onsets[fitting - 1]!.at;
	// A range that is wide but contains the shared time neither fits nor differs.
	const differedSince = compared.filter(o => o.at > lastFit && (o.idle.max < fit.at || o.idle.min > fit.at)).length;
	// Fitting ranges are at most a margin wide, which already covers one poll of slack here.
	const periods = countIdlePeriods(h, window, out.longerThan, compared);
	const pattern = oneClockTime(fit.onsets)
		? 'one_clock_time'
		: holds(fitting, compared.length + periods.longer)
			? 'repeated_early'
			: 'regular_onsets_only';
	return { ...out, pattern, typical, lastFit, differedSince, periods };
}
