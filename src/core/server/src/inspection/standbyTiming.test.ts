import { describe, expect, test } from 'bun:test';
import type { RecordedMinute, StateReading } from '../db/queries/standbyEvidence';
import type { Interval } from './quietStretch';
import {
	agreement,
	countIdlePeriods,
	earlyBar,
	fitTo,
	type History,
	isMeasured,
	judgeTiming,
	type Measured,
	observeOnsets,
	oneClockTime,
} from './standbyTiming';

const M = 60;
const T0 = 1_700_000_040;
const POLL = 30;
type Case = { h: History; window: Interval };

// One character per minute: `i` transfer, `t` busy time only, `q` idle, `.` no row, `r` reset.
// `S`, `W` and `U` are idle minutes with a standby, awake or unreadable reading 20 s in.
function history(pattern: string, holes: Interval[] = []): Case {
	const minutes: RecordedMinute[] = [];
	const states: StateReading[] = [{ at: T0 - 999, tier: 'spinning', raw: 'ACTIVE' }];
	[...pattern].forEach((c, i) => {
		const start = T0 + i * M;
		if (c === 'S') states.push({ at: start + 20, tier: 'sleep', raw: 'STANDBY' });
		if (c === 'W') states.push({ at: start + 20, tier: 'spinning', raw: 'ACTIVE' });
		if (c === 'U') states.push({ at: start + 20, tier: 'unreadable', raw: 'UNREADABLE' });
		if (c === '.') return;
		const activity = c === 'i' || c === 't' ? 'io' : c === 'r' ? 'reset' : 'idle';
		minutes.push({ start, from: start, to: start + M, activity, transfer: c === 'i' });
	});
	const window = { from: T0, to: T0 + pattern.length * M };
	const observed: Interval[] = [];
	let from = T0 - 999;
	for (const hole of holes) {
		observed.push({ from, to: T0 + hole.from });
		from = T0 + hole.to;
	}
	observed.push({ from, to: window.to + 999 });
	return { h: { minutes, states, observed }, window };
}

const q = (n: number) => 'q'.repeat(n);
const onsets = ({ h, window }: Case) => observeOnsets(h, window, POLL);
const why = (c: Case) => onsets(c).map(o => (isMeasured(o) ? 'measured' : o.unresolved.join()));
const judge = (c: Case) => judgeTiming(onsets(c), 1800, c.h, c.window);
// Standby read just after ten idle minutes, then a wake with the next cycle's I/O.
const TEN = `i${q(10)}SW`;

describe('gaps around an onset', () => {
	test('poll coverage must hold through the anchor and standby minutes', () => {
		const p = `i${q(10)}Sq`;
		expect(why(history(p))).toEqual(['measured']);
		for (const hole of [
			{ from: 10, to: 50 },
			{ from: 5 * M, to: 5 * M + 40 },
			{ from: 11 * M + 5, to: 11 * M + 15 },
			{ from: 11 * M + 25, to: 11 * M + 50 },
		]) {
			expect(why(history(p, [hole]))).toEqual(['unobserved']);
		}
	});

	test('busy time does not hide missed polls in its minute', () => {
		const hole = { from: 5 * M + 10, to: 5 * M + 50 };
		expect(why(history(`i${q(4)}t${q(5)}S`, [hole]))).toEqual(['unobserved']);
		expect(why(history(`i${q(10)}t${q(2)}S`, [{ from: 11 * M + 10, to: 11 * M + 50 }]))).toEqual(['unobserved']);
	});

	test('the state in force at the anchor counts, not only later changes', () => {
		expect(why(history(`Uqi${q(3)}W${q(6)}S`))).toEqual(['state_unknown']);
		const c = history(`i${q(3)}W${q(6)}S`);
		c.h.states.shift();
		expect(why(c)).toEqual(['state_unknown']);
	});

	test('repeated unreadable readings make one unresolved onset, and none while asleep', () => {
		expect(why(history(`i${q(3)}UWqUW${q(3)}S`))).toEqual(['state_unknown']);
		expect(why(history(`i${q(5)}SqUqSqUUqS`))).toEqual(['measured']);
	});

	test('several gaps in one idle period are one unresolved onset', () => {
		expect(why(history(`i${q(3)}.${q(3)}r${q(3)}.S`))).toEqual(['reset,unsampled']);
	});
});

describe('bounds', () => {
	const idle = (p: string) => onsets(history(p)).map(o => (isMeasured(o) ? o.idle : null));

	test('busy time lowers only the lower bound', () => {
		expect(idle(`i${q(10)}S`)).toEqual([{ min: 10 * M + 20 - 90, max: 11 * M + 20 }]);
		expect(idle(`i${q(6)}t${q(3)}S`)).toEqual([{ min: 3 * M + 20 - 90, max: 11 * M + 20 }]);
	});

	test('busy time in the standby minute leaves no lower bound', () => {
		const c = history(`i${q(10)}S`);
		c.h.minutes[11]!.activity = 'io';
		expect(onsets(c)).toMatchObject([{ idle: { min: 0, max: 11 * M + 20 } }]);
	});

	test('a wake after the last transfer lowers the lower bound', () => {
		const c = history(`${q(3)}i${q(4)}W${q(9)}S`);
		c.h.states.splice(1, 0, { at: T0 + 3 * M + 5, tier: 'sleep', raw: 'STANDBY' });
		expect(onsets(c)[1]).toMatchObject({ idle: { min: 10 * M - 90, max: 15 * M + 20 } });
	});
});

describe('one idle period is one piece of evidence', () => {
	const periods = (p: string, limit = 15 * M) => {
		const c = history(p);
		return countIdlePeriods(c.h, c.window, limit, onsets(c).filter(isMeasured));
	};

	test.each([
		['whole', `i${q(60)}i`],
		['cut by missing rows', `i${q(20)}.${q(20)}..${q(20)}i`],
		['cut by a reset', `i${q(20)}r${q(20)}i`],
		['cut by an unreadable state', `i${q(20)}UW${q(20)}i`],
		['cut by busy time', `i${q(20)}t${q(20)}i`],
		['cut every way', `i${q(20)}.${q(20)}r${q(20)}t${q(20)}UW${q(20)}i`],
	])('a long quiet period %s counts once', (_, p) => {
		expect(periods(p)).toEqual({ longer: 1, incomplete: 0 });
	});

	test('separate periods count separately', () => {
		expect(periods(`i${q(20)}i${q(20)}.${q(20)}i${q(5)}i`)).toEqual({ longer: 2, incomplete: 0 });
	});

	test('standby ends a period, so a long one after a wake without I/O is its own', () => {
		expect(periods(`i${q(10)}SW${q(20)}i`)).toEqual({ longer: 1, incomplete: 0 });
	});

	test('a period cut at either end of the window still counts by what was measured', () => {
		expect(periods(q(20))).toMatchObject({ longer: 1 });
		expect(periods(`${q(10)}i${q(10)}`)).toMatchObject({ longer: 0, incomplete: 0 });
	});

	test('pieces too short to decide add up to one incomplete period', () => {
		expect(periods(`i${q(8)}.${q(8)}t${q(8)}.i`)).toEqual({ longer: 0, incomplete: 1 });
		expect(periods(`i${q(9)}t${q(9)}i`)).toMatchObject({ longer: 0, incomplete: 1 });
	});

	test('a gap too short to hide a long period is nothing', () => {
		expect(periods(`i${q(5)}.${q(5)}i`)).toMatchObject({ longer: 0, incomplete: 0 });
	});

	test('time not watched is incomplete, not awake', () => {
		const c = history(`i${q(5)}S${q(40)}Wi`, [{ from: 10 * M, to: 40 * M }]);
		expect(countIdlePeriods(c.h, c.window, 15 * M, [])).toMatchObject({ longer: 0, incomplete: 1 });
	});

	test('a compared onset’s own period is not counted again', () => {
		const late = history(`${TEN.repeat(6)}i${q(25)}t${q(10)}SWi`);
		expect(judge(late)).toMatchObject({ pattern: 'repeated_early', fitting: 6, periods: { longer: 0, incomplete: 0 } });
		expect(judge(late).undecided).toBe(1);
	});

	test('an unresolved onset’s period can still be a measured counterexample', () => {
		const c = judge(history(`${TEN.repeat(6)}i${q(25)}.${q(3)}SWi`));
		expect(c).toMatchObject({ fitting: 6, periods: { longer: 1, incomplete: 0 } });
	});
});

describe('regular onsets and predicted idle periods are separate', () => {
	const long = `i${q(25)}`;

	test('the 80% bar applies to each', () => {
		const regular = history(`${TEN.repeat(8)}${long.repeat(2)}i`);
		expect(judge(regular)).toMatchObject({ pattern: 'repeated_early', fitting: 8, periods: { longer: 2 } });
		const partial = history(`${TEN.repeat(8)}${long.repeat(3)}i`);
		expect(judge(partial)).toMatchObject({ pattern: 'regular_onsets_only', fitting: 8, periods: { longer: 3 } });
		const scattered = [2, 5, 8, 11, 14, 17].map(n => `i${q(n)}SW`).join('');
		expect(judge(history(scattered)).pattern).toBe('some_early');
	});

	test('five repeats are needed', () => {
		expect(judge(history(`${TEN.repeat(4)}i`)).pattern).toBe('some_early');
		expect(judge(history(`${TEN.repeat(5)}i`)).pattern).toBe('repeated_early');
	});

	test('fragments of one long period no longer outweigh the onsets', () => {
		const c = judge(history(`${TEN.repeat(6)}i${q(20)}.${q(20)}.${q(20)}i`));
		expect(c).toMatchObject({ pattern: 'repeated_early', periods: { longer: 1 } });
	});

	test('incomplete periods never change the pattern, only how sure it is', () => {
		const hidden = `i${q(9)}.${q(9)}`;
		expect(judge(history(`${TEN.repeat(8)}${hidden}i`))).toMatchObject({ pattern: 'repeated_early' });
		expect(judge(history(`${TEN.repeat(8)}${hidden.repeat(5)}i`))).toMatchObject({
			pattern: 'repeated_early',
			periods: { longer: 0, incomplete: 5 },
		});
	});

	test('an undecided onset still counts against regularity', () => {
		const undecided = `i${q(15)}t${q(10)}SW`;
		expect(judge(history(`${TEN.repeat(5)}${undecided.repeat(2)}i`)).pattern).toBe('some_early');
	});

	test('scattered standbys do not agree because busy time widened their ranges', () => {
		const p = [5, 6, 8, 9, 11, 12].map(n => `i${q(n)}tSW`).join('');
		const c = judge(history(p));
		expect(
			agreement(
				onsets(history(p))
					.filter(isMeasured)
					.map(o => o.idle),
			).count,
		).toBe(6);
		expect(c).toMatchObject({ pattern: 'some_early', fitting: 0 });
	});
});

const onset = (at: number, min: number, max: number): Measured => ({
	at,
	raw: 'STANDBY',
	anchor: at - max,
	idle: { min, max },
});

describe('agreement', () => {
	test('matches a brute-force count', () => {
		const random = prng(7);
		for (let n = 0; n < 200; n++) {
			const ranges = Array.from({ length: n % 12 }, () => {
				const min = Math.floor(random() * 20);
				return { min, max: min + Math.floor(random() * 6) };
			});
			const at = (t: number) => ranges.filter(r => r.min <= t && t <= r.max).length;
			const best = agreement(ranges);
			expect(best.count).toBe(Math.max(0, ...ranges.map(r => at(r.max))));
			if (ranges.length > 0) expect(at(best.at)).toBe(best.count);
		}
	});

	test('no onsets fit nothing', () => {
		expect(fitTo([])).toEqual({ at: 0, onsets: [] });
		expect(fitTo([onset(T0, 0, 301)]).onsets).toEqual([]);
		expect(fitTo([onset(T0, 0, 300)]).onsets).toHaveLength(1);
	});
});

test('one odd standby does not hide a daily one', () => {
	const daily = Array.from({ length: 9 }, (_, i) => onset(T0 + i * 86_400 + i * 30, 500, 600));
	expect(oneClockTime([...daily, onset(T0 + 40_000, 500, 600)])).toBe(true);
	expect(oneClockTime(daily.map((o, i) => ({ ...o, at: o.at + i * 3600 })))).toBe(false);
	const midnight = Math.ceil(T0 / 86_400) * 86_400;
	expect(oneClockTime([-200, 86_400 + 200, 172_800 - 100].map(d => onset(midnight + d, 500, 600)))).toBe(true);
});

function prng(seed: number) {
	let s = seed;
	return () => {
		s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
		return (s >>> 8) / 2 ** 24;
	};
}

// A drive whose timer is known, recorded through random gaps, resets, missed polls and busy time.
function simulate(seed: number, timerSeconds: number): Case {
	const random = prng(seed);
	const minutes: RecordedMinute[] = [];
	const states: StateReading[] = [];
	const polls: number[] = [];
	let last = T0;
	let tier = '';
	let nextPoll = T0;
	const total = 3000;
	const busyShare = random() * 0.02;
	const lossShare = random() * 0.02;
	for (let i = 0; i < total; i++) {
		const start = T0 + i * M;
		const roll = random();
		const kind = roll < 0.03 ? 'transfer' : roll < 0.03 + busyShare ? 'busy' : 'none';
		const activeAt = start + 1 + Math.floor(random() * 56);
		const from = start - 3;
		const loss = random();
		while (nextPoll < start + M) {
			const woken = kind !== 'none' && activeAt <= nextPoll ? activeAt : last;
			if (random() > lossShare) {
				const now = nextPoll - woken >= timerSeconds ? 'sleep' : random() < lossShare / 4 ? 'unreadable' : 'spinning';
				if (now !== tier) states.push({ at: nextPoll, tier: now, raw: now === 'sleep' ? 'STANDBY' : 'ACTIVE' });
				tier = now;
				polls.push(nextPoll);
			}
			nextPoll += POLL;
		}
		if (kind !== 'none') last = activeAt;
		// A lost row loses its I/O too.
		if (loss < lossShare) continue;
		const activity = loss < lossShare * 1.5 ? 'reset' : kind === 'none' ? 'idle' : 'io';
		minutes.push({ start, from, to: start + 57, activity, transfer: activity === 'io' && kind === 'transfer' });
	}
	const observed: Interval[] = [];
	for (const p of polls) {
		const open = observed[observed.length - 1];
		if (open && p - open.to <= POLL + M) open.to = p;
		else observed.push({ from: p, to: p });
	}
	return { h: { minutes, states, observed }, window: { from: T0, to: T0 + total * M } };
}

test('against simulated drives, the true timer is always inside the range and never reads as early', () => {
	let measured = 0;
	let unresolved = 0;
	for (let seed = 1; seed <= 150; seed++) {
		const seconds = [600, 1200, 1800][seed % 3]!;
		const c = simulate(seed, seconds);
		const all = onsets(c);
		for (const o of all) {
			if (!isMeasured(o)) {
				unresolved++;
				continue;
			}
			measured++;
			expect(o.idle.min).toBeLessThanOrEqual(seconds);
			expect(o.idle.max).toBeGreaterThanOrEqual(seconds);
		}
		const own = judgeTiming(all, seconds, c.h, c.window);
		expect(own.early).toBe(0);
		// Every period a drive's own timer governs is either compared or incomplete.
		const fit = all.filter(isMeasured);
		expect(countIdlePeriods(c.h, c.window, seconds + 300, fit).longer).toBe(0);
	}
	expect(measured).toBeGreaterThan(1000);
	expect(unresolved).toBeGreaterThan(100);
});

test('the early bar leaves a third of the timer, and at least five minutes', () => {
	expect([5, 10, 30, 60].map(m => earlyBar(m * M) / M)).toEqual([0, 5, 20, 40]);
});
