import { describe, expect, test } from 'bun:test';
import {
	type Interval,
	longest,
	type PlatterMinute,
	qualifying,
	scanQuietStretches,
	type TierReading,
} from './quietStretch';

const M = 60;
const W0 = 1_700_000_040; // a minute boundary

// One character per minute from W0: `q` idle, `i` I/O, `r` reset, `.` no row.
function minutes(pattern: string, start = W0): PlatterMinute[] {
	const out: PlatterMinute[] = [];
	[...pattern].forEach((c, i) => {
		const s = start + i * M;
		if (c === '.') return;
		const activity = c === 'i' ? 'io' : c === 'r' ? 'reset' : 'idle';
		out.push({ start: s, from: s, to: s + M, activity });
	});
	return out;
}

const at = (minute: number, tier: string): TierReading => ({ at: W0 + minute * M, tier });
const spinning = [{ at: W0 - 3600, tier: 'spinning' }];
const always: Interval[] = [{ from: W0 - 86_400, to: W0 + 86_400 }];

function scan(
	pattern: string,
	o: { states?: TierReading[]; observed?: Interval[]; window?: Interval; buckets?: PlatterMinute[] } = {},
) {
	return scanQuietStretches({
		window: o.window ?? { from: W0, to: W0 + pattern.length * M },
		minutes: o.buckets ?? minutes(pattern),
		states: o.states ?? spinning,
		observed: o.observed ?? always,
	});
}

const shape = (s: ReturnType<typeof scan>) =>
	s.stretches.map(x => ({ from: (x.from - W0) / M, minutes: x.seconds / M, endedBy: x.endedBy }));

describe('scanQuietStretches', () => {
	test('a fully quiet, spinning window is one stretch reaching the window end', () => {
		const s = scan('q'.repeat(45));
		expect(shape(s)).toEqual([{ from: 0, minutes: 45, endedBy: 'window' }]);
		expect(s.minutes.quiet).toBe(45);
		expect(s.unresolved).toEqual([]);
	});

	test('a single I/O minute splits the stretch and belongs to neither side', () => {
		const s = scan(`${'q'.repeat(20)}i${'q'.repeat(20)}`);
		expect(shape(s)).toEqual([
			{ from: 0, minutes: 20, endedBy: 'io' },
			{ from: 21, minutes: 20, endedBy: 'window' },
		]);
		expect(s.minutes.io).toBe(1);
	});

	test('an unsampled minute breaks the stretch and is left unresolved, never quiet', () => {
		const s = scan(`${'q'.repeat(20)}.${'q'.repeat(20)}`);
		expect(shape(s)).toEqual([
			{ from: 0, minutes: 20, endedBy: 'unsampled' },
			{ from: 21, minutes: 20, endedBy: 'window' },
		]);
		expect(s.unresolved).toEqual([{ from: W0, to: W0 + 41 * M, seconds: 41 * M, gaps: ['unsampled'] }]);
	});

	test('a reset minute breaks the stretch like an unsampled one', () => {
		const s = scan(`${'q'.repeat(10)}r${'q'.repeat(10)}`);
		expect(shape(s).map(x => x.endedBy)).toEqual(['reset', 'window']);
		expect(s.unresolved[0]!.gaps).toEqual(['reset']);
		expect(s.minutes.reset).toBe(1);
	});

	test('I/O on either side bounds what a gap could hide', () => {
		const s = scan(`qqi${'.'.repeat(5)}iqq`);
		expect(s.unresolved).toEqual([{ from: W0 + 3 * M, to: W0 + 8 * M, seconds: 5 * M, gaps: ['unsampled'] }]);
	});

	test('a run with no gap is a stretch, never unresolved', () => {
		expect(scan('qqqiqqq').unresolved).toEqual([]);
	});

	test('two buckets that do not share a boundary sample are not one stretch', () => {
		const b = minutes('q'.repeat(10));
		b[5] = { ...b[5]!, from: b[5]!.from + 5 };
		const s = scan('', { buckets: b, window: { from: W0, to: W0 + 10 * M } });
		expect(shape(s).map(x => x.endedBy)).toEqual(['unsampled', 'window']);
		expect(s.stretches[1]!.from).toBe(W0 + 5 * M + 5);
		expect(s.unresolved[0]!.gaps).toEqual(['unsampled']);
	});

	test('a missing row the next one bridges from the last closing sample is measured, not a gap', () => {
		const b = minutes('q'.repeat(10)).filter(x => x.start !== W0 + 4 * M);
		b[4] = { ...b[4]!, from: W0 + 4 * M };
		const s = scan('', { buckets: b, window: { from: W0, to: W0 + 10 * M } });
		expect(shape(s)).toEqual([{ from: 0, minutes: 10, endedBy: 'window' }]);
		expect(s.minutes.quiet).toBe(10);
		expect(s.measured).toBe(10);
		expect(s.unresolved).toEqual([]);
	});

	test('a missing row the next one does not bridge stays unsampled', () => {
		const b = minutes('q'.repeat(10)).filter(x => x.start !== W0 + 4 * M);
		const s = scan('', { buckets: b, window: { from: W0, to: W0 + 10 * M } });
		expect(s.minutes.unsampled).toBe(1);
		expect(s.measured).toBe(9);
	});

	test('only a stretch starting on the window’s first minute is marked as possibly older', () => {
		const s = scan('qqqiqqq');
		expect(s.stretches.map(x => x.truncated)).toEqual([true, false]);
	});

	test('the stretch is timed by the samples that bracketed it, not the bucket grid', () => {
		const b = minutes('q'.repeat(3)).map(x => ({ ...x, from: x.from - 2, to: x.to - 2 }));
		const s = scan('', { buckets: b, window: { from: W0, to: W0 + 3 * M } });
		expect(s.stretches[0]).toMatchObject({ from: W0 - 2, to: W0 + 3 * M - 2, seconds: 3 * M });
	});

	describe('power state', () => {
		test('a sleep reading ends the stretch, and the minute it lands in is asleep', () => {
			const s = scan('q'.repeat(40), { states: [...spinning, at(30.5, 'sleep')] });
			expect(shape(s)).toEqual([{ from: 0, minutes: 30, endedBy: 'asleep' }]);
			expect(s.minutes.asleep).toBe(10);
			expect(s.unresolved).toEqual([]);
		});

		test('a stretch starts afresh after the drive wakes with no I/O', () => {
			const s = scan('q'.repeat(40), { states: [at(-5, 'sleep'), at(9.5, 'spinning')] });
			expect(shape(s)).toEqual([{ from: 10, minutes: 30, endedBy: 'window' }]);
			expect(s.minutes.asleep).toBe(10);
		});

		test('a reading exactly on the boundary belongs to the minute it starts', () => {
			const s = scan('q'.repeat(10), { states: [...spinning, at(5, 'sleep')] });
			expect(shape(s)).toEqual([{ from: 0, minutes: 5, endedBy: 'asleep' }]);
		});

		test('low power is awake, and the stretch says it was there', () => {
			const s = scan('q'.repeat(20), { states: [...spinning, at(5, 'low_power'), at(8, 'spinning')] });
			expect(s.stretches).toHaveLength(1);
			expect(s.stretches[0]!.lowPower).toBe(true);
			expect(scan('q'.repeat(20)).stretches[0]!.lowPower).toBe(false);
		});

		test('an unreadable state is a gap, not awake', () => {
			const s = scan('q'.repeat(30), { states: [...spinning, at(10, 'unreadable'), at(15, 'spinning')] });
			expect(shape(s)).toEqual([
				{ from: 0, minutes: 10, endedBy: 'state_unknown' },
				{ from: 15, minutes: 15, endedBy: 'window' },
			]);
			expect(s.unresolved[0]!.gaps).toEqual(['state_unknown']);
		});

		test('with no reading before the window, the state is unknown until the first one', () => {
			const s = scan('q'.repeat(20), { states: [at(4.5, 'spinning')] });
			expect(shape(s)).toEqual([{ from: 5, minutes: 15, endedBy: 'window' }]);
			expect(s.minutes.state_unknown).toBe(5);
		});

		test('an unknown tier name is never read as awake', () => {
			expect(scan('qqq', { states: [{ at: W0 - 1, tier: 'unsupported' }] }).stretches).toEqual([]);
		});

		test('a sleep reading in an unsampled minute still settles it', () => {
			const s = scan(`qq..qq`, { states: [...spinning, at(2.5, 'sleep'), at(3.5, 'spinning')] });
			expect(s.minutes.asleep).toBe(2);
			expect(s.unresolved).toEqual([]);
		});

		test('measured I/O wins over a sleep reading in the same minute', () => {
			const s = scan('qqiqq', { states: [...spinning, at(2.5, 'sleep'), at(2.8, 'spinning')] });
			expect(s.minutes).toMatchObject({ io: 1, asleep: 0, quiet: 4 });
		});
	});

	describe('observation', () => {
		test('a minute SpinWatch was not running for is a gap, even with a platter row', () => {
			const observed = [
				{ from: W0 - 3600, to: W0 + 10 * M },
				{ from: W0 + 15 * M, to: W0 + 3600 },
			];
			const s = scan('q'.repeat(30), { observed });
			expect(shape(s)).toEqual([
				{ from: 0, minutes: 10, endedBy: 'unobserved' },
				{ from: 15, minutes: 15, endedBy: 'window' },
			]);
			expect(s.minutes.unobserved).toBe(5);
			expect(s.unresolved[0]!.gaps).toEqual(['unobserved']);
		});

		test('a session must cover the whole minute', () => {
			const s = scan('qqq', { observed: [{ from: W0 + 30, to: W0 + 3600 }] });
			expect(s.minutes).toMatchObject({ unobserved: 1, quiet: 2 });
		});

		test('no session at all leaves nothing measured as quiet', () => {
			expect(scan('qqq', { observed: [] }).minutes.unobserved).toBe(3);
		});
	});

	describe('window edges', () => {
		test('buckets outside the window are ignored', () => {
			const buckets = minutes('q'.repeat(30), W0 - 10 * M);
			const s = scan('', { buckets, window: { from: W0, to: W0 + 10 * M } });
			expect(shape(s)).toEqual([{ from: 0, minutes: 10, endedBy: 'window' }]);
		});

		test('a window starting mid-minute begins on the next whole bucket', () => {
			const s = scan('q'.repeat(10), { window: { from: W0 + 1, to: W0 + 10 * M } });
			expect(shape(s)).toEqual([{ from: 1, minutes: 9, endedBy: 'window' }]);
		});

		test('a bucket still open at the window end is not counted', () => {
			const s = scan('q'.repeat(10), { window: { from: W0, to: W0 + 9 * M + 30 } });
			expect(s.minutes.quiet).toBe(9);
		});

		test('an empty window yields nothing', () => {
			const s = scan('', { window: { from: W0, to: W0 } });
			expect(s.stretches).toEqual([]);
			expect(s.unresolved).toEqual([]);
		});
	});
});

describe('qualifying', () => {
	const threshold = 30 * M + 30;

	test('a stretch exactly at the threshold does not qualify; one second past does', () => {
		const exact = scan('', {
			buckets: [{ start: W0, from: W0, to: W0 + threshold, activity: 'idle' }],
			window: { from: W0, to: W0 + M },
		});
		expect(exact.stretches[0]!.seconds).toBe(threshold);
		expect(qualifying(exact, threshold).stretches).toEqual([]);
		expect(qualifying(exact, threshold - 1).stretches).toHaveLength(1);
	});

	test('31 quiet minutes clear T=30 plus a 30s poll, 30 do not', () => {
		expect(qualifying(scan('q'.repeat(31)), threshold).stretches).toHaveLength(1);
		expect(qualifying(scan('q'.repeat(30)), threshold).stretches).toEqual([]);
	});

	test('a stretch that ended in sleep still qualifies when it ran past the timer', () => {
		const s = scan('q'.repeat(60), { states: [...spinning, at(45.5, 'sleep')] });
		expect(qualifying(s, threshold).stretches.map(x => x.endedBy)).toEqual(['asleep']);
	});

	test('sorts qualifying stretches longest first and applies the same bar to unresolved runs', () => {
		const s = scan(`${'q'.repeat(35)}i${'q'.repeat(50)}i${'q'.repeat(20)}.${'q'.repeat(20)}`);
		const q = qualifying(s, threshold);
		expect(q.stretches.map(x => x.seconds / M)).toEqual([50, 35]);
		expect(q.unresolved.map(x => x.seconds / M)).toEqual([41]);
		expect(longest(s.stretches)!.seconds).toBe(50 * M);
		expect(longest([])).toBeNull();
	});
});
