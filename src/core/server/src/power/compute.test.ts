import { describe, expect, test } from 'bun:test';
import type { RawPowerState, Tier } from '@spinwatch/shared';
import { type BusyChunk, computePower, type PowerInput, type Reading } from './compute';
import { dayEdges, dayOrWeekEdges, MAX_BINS, stepEdges, weekEdges } from './edges';

const W = { ACTIVE: 8, IDLE: 5, IDLE_C: 3, STANDBY_Z: 1 };
const H = 3600;
const r = (at: number, raw: RawPowerState, tier: Tier): Reading => ({ at, raw, tier });
const minute = (from: number, busyMs: number, measured = 60): BusyChunk => ({
	from,
	to: from + 60,
	busyMs,
	measuredSeconds: measured,
	fine: true,
});

function input(over: Partial<PowerInput>): PowerInput {
	return {
		window: { from: 0, to: 4 * H },
		now: 10 * H,
		readings: [],
		priorAwake: null,
		covered: [{ from: 0, to: 10 * H }],
		busy: [],
		wattage: W,
		wakes: [],
		edges: [0, 4 * H],
		...over,
	};
}

describe('computePower', () => {
	test('busy time is priced at ACTIVE and the rest of an ACTIVE reading at IDLE', () => {
		const out = computePower(
			input({
				window: { from: 0, to: H },
				edges: [0, H],
				readings: [r(0, 'ACTIVE', 'spinning')],
				busy: [minute(0, 30_000)],
			}),
		);
		expect(out.totals.busy_seconds).toBe(30);
		expect(out.totals.used_wh).toBeCloseTo((30 * 8 + 3570 * 5) / H);
		const rows = Object.fromEntries(out.states.map(s => [s.priced_as, s]));
		expect(rows.ACTIVE).toMatchObject({ reading: 'ACTIVE', seconds: 30, split: false });
		expect(rows.IDLE).toMatchObject({ reading: 'ACTIVE', seconds: 3570, split: true });
	});

	test('with no ACTIVE figure, busy time is priced at idle and flagged as a lower bound', () => {
		const out = computePower(
			input({
				wattage: { IDLE: 5, STANDBY_Z: 1 },
				window: { from: 0, to: H },
				edges: [0, H],
				readings: [r(0, 'ACTIVE', 'spinning')],
				busy: [minute(0, 30_000)],
			}),
		);
		expect(out.totals.used_wh).toBeCloseTo(5);
		expect(out.totals.caveats).toContain('active_assumed_idle');
		expect(out.states.find(s => s.priced_as === 'ACTIVE')).toMatchObject({ assumed: true, watts: 5, seconds: 30 });
		expect(out.levels[0]).toEqual({ state: 'ACTIVE', watts: null, used: true });
		expect(out.bins[0]!.by_state).toEqual({ ACTIVE: 30, IDLE: 3570 });
	});

	test('saved is standby time × (state before standby − standby), independent of busy time', () => {
		const readings = [r(0, 'IDLE_C', 'low_power'), r(H, 'STANDBY_Z', 'sleep'), r(3 * H, 'ACTIVE', 'spinning')];
		const quiet = computePower(input({ readings }));
		const busy = computePower(input({ readings, busy: [minute(3 * H, 60_000), minute(10, 60_000)] }));
		expect(quiet.totals.saved_wh).toBeCloseTo(2 * (3 - 1));
		expect(busy.totals.saved_wh).toBeCloseTo(2 * (3 - 1));
		expect(quiet.totals.standby_periods).toBe(1);
		expect(quiet.totals.longest_standby_seconds).toBe(2 * H);
		expect(quiet.totals.baseline).toEqual({ state: 'IDLE_C', watts: 3 });
		expect(quiet.totals.no_standby_wh).toBeCloseTo((quiet.totals.used_wh ?? 0) + 4);
	});

	test('a period carried in at the window start uses the last awake reading before it', () => {
		const out = computePower(
			input({ readings: [r(-H, 'STANDBY_Z', 'sleep')], priorAwake: r(-2 * H, 'ACTIVE', 'spinning') }),
		);
		expect(out.totals.saved_wh).toBeCloseTo(4 * (5 - 1));
	});

	test('an unreadable reading before standby is not its replacement', () => {
		const out = computePower(
			input({
				readings: [r(0, 'IDLE_C', 'low_power'), r(H, 'UNREADABLE', 'unreadable'), r(H + 60, 'STANDBY_Z', 'sleep')],
			}),
		);
		expect(out.totals.saved_wh).toBeCloseTo(((4 * H - H - 60) * (3 - 1)) / H);
	});

	test('an hourly chunk straddling the window start adds only its share inside', () => {
		const out = computePower(
			input({
				window: { from: H / 2, to: H },
				edges: [H / 2, H],
				readings: [r(0, 'ACTIVE', 'spinning')],
				busy: [{ from: 0, to: H, busyMs: 1_200_000, measuredSeconds: H, fine: false }],
			}),
		);
		expect(out.totals.busy_seconds).toBeCloseTo(600);
	});

	test('busy time inside standby readings is dropped, not priced', () => {
		const out = computePower(
			input({
				window: { from: 0, to: H },
				edges: [0, H],
				readings: [r(0, 'STANDBY_Z', 'sleep')],
				busy: [minute(0, 20_000)],
			}),
		);
		expect(out.totals.busy_seconds).toBe(0);
		expect(out.totals.used_wh).toBeCloseTo(1);
	});

	test('time in an unpriced state blanks used energy but not saved', () => {
		const out = computePower(
			input({ readings: [r(0, 'IDLE_B', 'spinning'), r(H, 'STANDBY_Z', 'sleep')], priorAwake: null }),
		);
		expect(out.totals.used_wh).toBeNull();
		expect(out.totals.unpriced).toEqual(['IDLE_B']);
		expect(out.levels.filter(l => l.watts === null)).toEqual([{ state: 'IDLE_B', watts: null, used: true }]);
		expect(out.totals.caveats).toContain('unpriced_state');
		expect(out.totals.saved_wh).toBeNull(); // replacement IDLE_B is unpriced too
		const priced = computePower(
			input({ readings: [r(0, 'IDLE_B', 'spinning'), r(H, 'IDLE_C', 'low_power'), r(2 * H, 'STANDBY_Z', 'sleep')] }),
		);
		expect(priced.totals.used_wh).toBeNull();
		expect(priced.totals.saved_wh).toBeCloseTo(2 * 2);
	});

	test('no wattage profile blanks every energy figure', () => {
		const out = computePower(input({ wattage: null, readings: [r(0, 'ACTIVE', 'spinning')] }));
		expect(out.totals).toMatchObject({
			used_wh: null,
			saved_wh: null,
			avg_w: null,
			caveats: ['no_profile', 'busy_unmeasured'],
		});
		expect(out.levels).toEqual([]);
	});

	test('time outside coverage or unreadable is unobserved and unpriced', () => {
		const out = computePower(
			input({
				readings: [r(0, 'ACTIVE', 'spinning'), r(2 * H, 'UNREADABLE', 'unreadable')],
				covered: [{ from: H, to: 10 * H }],
			}),
		);
		expect(out.totals.observed_seconds).toBe(H);
		expect(out.totals.unobserved_seconds).toBe(3 * H);
		expect(out.totals.used_wh).toBeCloseTo(5);
	});

	test('a drive whose power state is not read is unobserved, not awake', () => {
		const out = computePower(input({ readings: [r(0, 'UNSUPPORTED', 'unsupported')] }));
		expect(out.totals.observed_seconds).toBe(0);
		expect(out.bins[0]!.seconds.awake).toBe(0);
		expect(out.bins[0]!.seconds.unobserved).toBe(4 * H);
	});

	test('nothing after now is counted', () => {
		const out = computePower(input({ now: H, readings: [r(0, 'ACTIVE', 'spinning')] }));
		expect(out.totals.observed_seconds).toBe(H);
		expect(out.bins[0]!.seconds.unobserved).toBe(0);
	});

	test('bins split readings and place busy time where it happened', () => {
		const out = computePower(
			input({
				window: { from: 0, to: 2 * H },
				edges: stepEdges(0, 2 * H, H),
				readings: [r(0, 'ACTIVE', 'spinning')],
				busy: [minute(H + 60, 60_000)],
			}),
		);
		expect(out.bins.map(b => b.seconds.busy)).toEqual([0, 60]);
		expect(out.bins[0]!.avg_w).toBeCloseTo(5);
		expect(out.bins[1]!.avg_w).toBeCloseTo((60 * 8 + 3540 * 5) / H);
	});

	test('wakes count into their bins', () => {
		const out = computePower(input({ edges: stepEdges(0, 4 * H, H), wakes: [10, H + 5, H + 6, 5 * H] }));
		expect(out.totals.wakes).toBe(3);
		expect(out.bins.map(b => b.wakes)).toEqual([1, 2, 0, 0]);
	});

	test('timer tail runs from the last busy minute to entering standby', () => {
		const busy = Array.from({ length: 60 }, (_, i) => minute(i * 60, i === 20 ? 5_000 : 0));
		const out = computePower(
			input({
				window: { from: 0, to: 2 * H },
				edges: [0, 2 * H],
				readings: [r(0, 'ACTIVE', 'spinning'), r(H, 'STANDBY_Z', 'sleep')],
				busy,
			}),
		);
		expect(out.totals.timer_tail).toEqual({ seconds: H - 21 * 60, wh: ((H - 21 * 60) * (5 - 1)) / H, periods: 1 });
	});

	test('no timer tail without minute-resolution busy data before the period', () => {
		const out = computePower(
			input({
				readings: [r(0, 'ACTIVE', 'spinning'), r(H, 'STANDBY_Z', 'sleep')],
				busy: [{ from: 0, to: H, busyMs: 0, measuredSeconds: H, fine: false }],
			}),
		);
		expect(out.totals.timer_tail).toBeNull();
	});

	test('levels mark the states the window used', () => {
		const out = computePower(input({ readings: [r(0, 'IDLE_C', 'low_power')] }));
		expect(out.levels).toEqual([
			{ state: 'ACTIVE', watts: 8, used: false },
			{ state: 'IDLE', watts: 5, used: false },
			{ state: 'IDLE_C', watts: 3, used: true },
			{ state: 'STANDBY_Z', watts: 1, used: false },
		]);
	});
});

describe('dayEdges', () => {
	test('local midnights, with a 25-hour day across the end of DST', () => {
		const from = Date.UTC(2025, 9, 31, 12) / 1000; // Oct 31, 08:00 EDT
		const to = Date.UTC(2025, 10, 4, 12) / 1000;
		const edges = dayEdges(from, to, 'America/New_York');
		expect(edges[0]).toBe(from);
		expect(edges.at(-1)).toBe(to);
		const mids = edges.slice(1, -1).map(t => new Date(t * 1000).toISOString());
		expect(mids).toEqual([
			'2025-11-01T04:00:00.000Z',
			'2025-11-02T04:00:00.000Z',
			'2025-11-03T05:00:00.000Z',
			'2025-11-04T05:00:00.000Z',
		]);
	});

	test.each([
		[
			'America/Havana',
			'2025-11-01T12:00:00Z',
			'2025-11-03T12:00:00Z',
			['2025-11-02T04:00:00.000Z', '2025-11-03T05:00:00.000Z'],
		],
		[
			'America/Havana',
			'2025-03-08T12:00:00Z',
			'2025-03-10T12:00:00Z',
			['2025-03-09T05:00:00.000Z', '2025-03-10T04:00:00.000Z'],
		],
		[
			'Pacific/Apia',
			'2011-12-29T12:00:00Z',
			'2011-12-31T12:00:00Z',
			['2011-12-30T10:00:00.000Z', '2011-12-31T10:00:00.000Z'],
		],
	] as const)('resolves repeated or skipped midnights in %s from %s', (zone, from, to, expected) => {
		const edges = dayEdges(Date.parse(from) / 1000, Date.parse(to) / 1000, zone);
		expect(edges.slice(1, -1).map(edge => new Date(edge * 1000).toISOString())).toEqual([...expected]);
	});
});

describe('long ranges', () => {
	test('past MAX_BINS days, day bins become weeks; a capped week stride covers the whole range', () => {
		const from = Date.UTC(2015, 0, 1) / 1000;
		const to = Date.UTC(2026, 0, 1) / 1000;
		const edges = dayOrWeekEdges(from, to, 'UTC');
		expect(edges.length - 1).toBeLessThanOrEqual(MAX_BINS);
		expect(edges[1]! - edges[0]!).toBe(7 * 86_400);
		const weeks = weekEdges(from, to, 'UTC', 200);
		expect(weeks.length - 1).toBeLessThanOrEqual(201);
		expect(weeks.at(-1)! - weeks.at(-2)!).toBeLessThanOrEqual(weeks[1]! - weeks[0]!);
	});
});
