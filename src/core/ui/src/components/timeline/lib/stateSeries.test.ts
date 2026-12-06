import { describe, test, expect } from 'vitest';
import { UNKNOWN_STATE, rawToTimelineState } from '@spinwatch/shared';
import type { TimelineSegment } from '@spinwatch/shared';
import type { DiskState, Coverage } from '../../../api';
import * as ref from '../../../test/segmentReference';
import {
	EMPTY_SERIES,
	UNKNOWN,
	appendChange,
	codeOf,
	fleetAsleepPct,
	foldPool,
	quantizeBands,
	segmentAt,
	seriesFromSegments,
	seriesFromTiles,
	seriesToSegments,
	stateAt,
	windowStats,
	type DiskTile,
	type StateSeries,
} from './stateSeries';

// Deterministic PRNG so a failure reproduces.
function rng(seed: number) {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		return (x >>> 0) / 2 ** 32;
	};
}

const COMMON = ['active', 'idle', 'idle_c', 'standby', 'sleep'];
const RARE = ['unknown', 'unreadable', 'unsupported'];

function history(rand: () => number, { gaps = false, rare = true } = {}): { segments: TimelineSegment[]; now: number } {
	const segments: TimelineSegment[] = [];
	let at = 1_000_000;
	let prev = '';
	const count = 1 + Math.floor(rand() * 40);
	for (let i = 0; i < count; i++) {
		let state = rare && rand() < 0.08 ? RARE[Math.floor(rand() * RARE.length)]! : COMMON[Math.floor(rand() * 5)]!;
		if (state === prev) state = state === 'active' ? 'standby' : 'active';
		const len = 1 + Math.floor(rand() * 5000);
		segments.push({ startedAt: at, endedAt: at + len, state });
		at += len;
		if (gaps && rand() < 0.15) {
			at += 1 + Math.floor(rand() * 3000);
			prev = '';
		} else prev = state;
	}
	segments[segments.length - 1]!.endedAt = null;
	return { segments, now: at + Math.floor(rand() * 2000) };
}

const known = (s: string | null | undefined) => s ?? UNKNOWN_STATE;

describe('equivalence with the segment implementations', () => {
	test('stateAt and segmentAt', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rand = rng(seed);
			const { segments, now } = history(rand, { gaps: true });
			const series = seriesFromSegments(segments);
			for (let k = 0; k < 40; k++) {
				const x = segments[0]!.startedAt - 500 + Math.floor(rand() * (now - segments[0]!.startedAt + 1500));
				expect(known(stateAt(series, x, now)), `seed ${seed} x ${x}`).toBe(known(ref.stateAt(segments, x, now)));
			}
		}
	});

	test('windowStats over windows the history covers', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rand = rng(seed);
			const { segments, now } = history(rand);
			const series = seriesFromSegments(segments);
			const lo = segments[0]!.startedAt;
			const a = lo + Math.floor(rand() * (now - lo));
			const window = { start: a, end: a + 1 + Math.floor(rand() * (now - a)) };
			const mine = windowStats(series, window, now);
			const theirs = ref.windowStats(segments, window, now);
			expect(mine.wakes, `seed ${seed}`).toBe(theirs.wakes);
			// The one intended change: a window with no evidenced time reads null, not 0%.
			if (mine.asleepPct === null && theirs.asleepPct !== null) expect(theirs.asleepPct).toBe(0);
			else expect(mine.asleepPct, `seed ${seed}`).toBe(theirs.asleepPct);
		}
	});

	test('fleetAsleepPct', () => {
		for (let seed = 1; seed <= 200; seed++) {
			const rand = rng(seed);
			const lists = [history(rand, { gaps: true }), history(rand, { gaps: true }), history(rand)];
			const now = Math.max(...lists.map(l => l.now));
			const window = { start: 999_000 + Math.floor(rand() * 50_000), end: 1_000_000 + Math.floor(rand() * 200_000) };
			expect(
				fleetAsleepPct(
					lists.map(l => seriesFromSegments(l.segments)),
					window,
					now,
				),
				`seed ${seed}`,
			).toBe(
				ref.fleetAsleepPct(
					lists.map(l => l.segments),
					window,
					now,
				),
			);
		}
	});

	test('the pool fold', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rand = rng(seed);
			const members = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => history(rand, { gaps: rand() < 0.5 }));
			const now = Math.max(...members.map(m => m.now));
			const theirs = ref.aggregatePoolSegments(members, now);
			const mine = foldPool(members.map(m => seriesFromSegments(m.segments)));
			for (let k = 0; k < 60; k++) {
				const x = 999_000 + Math.floor(rand() * (now - 999_000));
				expect(known(stateAt(mine, x, now)), `seed ${seed} x ${x}`).toBe(known(ref.stateAt(theirs, x, now)));
			}
		}
	});

	test('quantizeBands', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rand = rng(seed);
			const { segments, now } = history(rand, { gaps: rand() < 0.5 });
			const series = seriesFromSegments(segments);
			const a = 990_000 + Math.floor(rand() * (now - 990_000));
			const window = { start: a, end: a + 1 + Math.floor(rand() * (now - a + 5000)) };
			const width = 1 + Math.floor(rand() * 400);
			// The oracle reads gaps as explicit unknown runs, which is how real
			// data always reached it: buildSegments filled coverage gaps that way.
			expect(quantizeBands(series, window, width, now), `seed ${seed}`).toEqual(
				ref.quantizeBands(seriesToSegments(series), window, width, now),
			);
		}
	});

	test('appendChange', () => {
		for (let seed = 1; seed <= 200; seed++) {
			const rand = rng(seed);
			const { segments, now } = history(rand);
			const at = segments[0]!.startedAt + Math.floor(rand() * (now - segments[0]!.startedAt + 2000));
			const state = COMMON[Math.floor(rand() * 5)]!;
			const theirs = ref.appendLiveSegment(segments, at, state);
			const mine = appendChange(seriesFromSegments(segments), at, state);
			const end = Math.max(now, at) + 1000;
			for (let k = 0; k < 40; k++) {
				const x = segments[0]!.startedAt + Math.floor(rand() * (end - segments[0]!.startedAt));
				expect(known(stateAt(mine, x, end)), `seed ${seed}`).toBe(known(ref.stateAt(theirs, x, end)));
			}
		}
	});

	test('tiles assemble to what buildSegments drew from the same rows', () => {
		const RAW = ['ACTIVE', 'IDLE_A', 'IDLE_B', 'IDLE_C', 'STANDBY', 'STANDBY_Z', 'SLEEP', 'UNREADABLE', 'UNMONITORED'];
		const TILE = 3600;
		for (let seed = 1; seed <= 200; seed++) {
			const rand = rng(seed);
			const base = 1_700_000_000 - (1_700_000_000 % TILE);
			let at = base + Math.floor(rand() * TILE);
			const rows: DiskState[] = [];
			for (let i = 0; i < 1 + Math.floor(rand() * 80); i++) {
				rows.push({ recorded_at: at, raw_state: RAW[Math.floor(rand() * RAW.length)]! } as DiskState);
				at += 1 + Math.floor(rand() * 600);
			}
			const nowS = at + Math.floor(rand() * 600);
			const coverage: Coverage[] = [];
			let c = base + Math.floor(rand() * 1200);
			while (c < nowS) {
				const end = Math.min(nowS, c + 600 + Math.floor(rand() * 9000));
				coverage.push({ started_at: c, effective_end: end } as Coverage);
				c = end + Math.floor(rand() * 900);
			}
			if (coverage.length === 0) continue;
			const absentSince = rand() < 0.2 ? (at - Math.floor(rand() * 300)) * 1000 : null;
			const theirs = ref.buildSegments(rows, coverage, nowS * 1000, absentSince);
			const count = Math.ceil((nowS - base) / TILE);
			const mine = seriesFromTiles({
				from: base * 1000,
				tileMs: TILE * 1000,
				tiles: serverTiles(rows, base, TILE, count),
				coverage: coverage.map(v => [v.started_at * 1000, v.effective_end * 1000] as const),
				open: true,
				absentSince,
			});
			for (let k = 0; k < 80; k++) {
				const x = base * 1000 + Math.floor(rand() * (nowS - base) * 1000);
				expect(known(stateAt(mine, x, nowS * 1000)), `seed ${seed} x ${x}`).toBe(
					known(ref.stateAt(theirs, x, nowS * 1000)),
				);
			}
		}
	});
});

// The server's tiling (#462), restated: collapse to drawn states, every tile
// opening on the state held entering it.
function serverTiles(rows: DiskState[], from: number, tile: number, count: number): DiskTile[] {
	const out: DiskTile[] = [];
	let held: number | null = null;
	let i = 0;
	for (let k = 0; k < count; k++) {
		const end = from + (k + 1) * tile;
		const t: DiskTile = { start: held, t: [], s: [], truncated: false };
		for (; i < rows.length && rows[i]!.recorded_at < end; i++) {
			const code = codeOf(rawToTimelineState(rows[i]!.raw_state));
			if (code === held) continue;
			held = code;
			t.t.push(rows[i]!.recorded_at * 1000);
			t.s.push(code);
		}
		out.push(t);
	}
	return out;
}

const S = (state: string) => codeOf(state);
const tile = (start: string | null, rows: [number, string][] = [], truncated = false): DiskTile => ({
	start: start === null ? null : S(start),
	t: rows.map(r => r[0]),
	s: rows.map(r => S(r[1])),
	truncated,
});

describe('seriesFromTiles: the drawing rules', () => {
	const run = (tiles: (DiskTile | null)[], open = false) =>
		seriesFromTiles({ from: 0, tileMs: 100, tiles, coverage: [[0, 10_000]], open });

	test("each tile opens on its own start, never the previous tile's state", () => {
		const s = run([tile('active', [[50, 'idle']]), tile('standby')]);
		expect(stateAt(s, 99, 1000)).toBe('idle');
		expect(stateAt(s, 100, 1000)).toBe('standby');
	});

	test('a missing tile is unknown, not its neighbour carried across', () => {
		const s = run([tile('active'), null, tile('standby')]);
		expect(known(stateAt(s, 150, 1000))).toBe(UNKNOWN_STATE);
		expect(stateAt(s, 250, 1000)).toBe('standby');
	});

	test('a null start is unknown until the first change', () => {
		const s = run([tile(null, [[40, 'idle']])]);
		expect(known(stateAt(s, 10, 1000))).toBe(UNKNOWN_STATE);
		expect(stateAt(s, 40, 1000)).toBe('idle');
	});

	test('a truncated tile is unknown after its last change', () => {
		const s = run([tile('active', [[30, 'standby']], true), tile('idle')]);
		expect(known(stateAt(s, 60, 1000))).toBe(UNKNOWN_STATE);
		expect(stateAt(s, 100, 1000)).toBe('idle');
	});

	test('a closed run ends at its last tile; an open one holds to now', () => {
		expect(known(stateAt(run([tile('active')]), 150, 1000))).toBe(UNKNOWN_STATE);
		expect(stateAt(run([tile('active')], true), 150, 1000)).toBe('active');
	});

	test('a live tile covered to its end draws nothing past now, and its run stays open', () => {
		const s = seriesFromTiles({ from: 0, tileMs: 600, tiles: [tile('standby')], coverage: [[0, 600]], open: true });
		const now = 100;
		expect(stateAt(s, now, now)).toBe('standby');
		expect(known(stateAt(s, 200, now))).toBe(UNKNOWN_STATE);
		expect(windowStats(s, { start: 200, end: 300 }, now).asleepPct).toBeNull();
		expect(segmentAt(s, 50, now)?.endedAt).toBeNull();
	});

	test('a stale heartbeat still ends coverage inside a live tile', () => {
		const s = seriesFromTiles({ from: 0, tileMs: 600, tiles: [tile('standby')], coverage: [[0, 80]], open: true });
		expect(known(stateAt(s, 90, 100))).toBe(UNKNOWN_STATE);
	});

	test('nothing is drawn outside coverage', () => {
		const s = seriesFromTiles({ from: 0, tileMs: 100, tiles: [tile('active')], coverage: [[20, 60]], open: true });
		expect(known(stateAt(s, 10, 1000))).toBe(UNKNOWN_STATE);
		expect(stateAt(s, 30, 1000)).toBe('active');
		expect(known(stateAt(s, 70, 1000))).toBe(UNKNOWN_STATE);
	});

	test('a pulled drive stays unknown past a later tile that reopens its last state', () => {
		const s = seriesFromTiles({
			from: 0,
			tileMs: 100,
			tiles: [tile('standby'), null, tile('standby')],
			coverage: [[0, 10_000]],
			open: false,
			absentSince: 50,
		});
		expect(stateAt(s, 40, 1000)).toBe('standby');
		expect(known(stateAt(s, 250, 1000))).toBe(UNKNOWN_STATE);
		expect(windowStats(s, { start: 0, end: 300 }, 1000).asleepPct).toBe(100);
		expect(fleetAsleepPct([s], { start: 50, end: 300 }, 1000)).toBeNull();
	});

	test('the flip: a busy week back reads its own states, not the state before the window', () => {
		// Before #462 a window over 200 changes lost its oldest rows and the carry-in
		// anchor painted across them. Every tile now knows its own start.
		const tiles = Array.from({ length: 20 }, (_, k) =>
			tile(
				k % 2 ? 'idle' : 'standby',
				Array.from({ length: 30 }, (_, i) => [k * 100 + 1 + i * 3, i % 2 ? 'standby' : 'idle'] as [number, string]),
			),
		);
		const s = run(tiles, true);
		const truth = (x: number) => {
			const k = Math.floor(x / 100);
			const i = Math.floor((x - k * 100 - 1) / 3);
			if (x - k * 100 < 1) return k % 2 ? 'idle' : 'standby';
			return i >= 30 ? 'standby' : i % 2 ? 'standby' : 'idle';
		};
		for (let x = 0; x < 2000; x += 7) expect(stateAt(s, x, 3000), `x ${x}`).toBe(truth(x));
	});
});

describe('StateSeries', () => {
	test('a change at the instant of the last replaces it, and repeats are dropped', () => {
		const s = seriesFromSegments([
			{ startedAt: 0, endedAt: 10, state: 'active' },
			{ startedAt: 10, endedAt: 20, state: 'active' },
			{ startedAt: 20, endedAt: null, state: 'standby' },
		]);
		expect(seriesToSegments(s)).toEqual([
			{ startedAt: 0, endedAt: 20, state: 'active' },
			{ startedAt: 20, endedAt: null, state: 'standby' },
		]);
	});

	test('segmentAt reports the whole run, and the ongoing one includes now', () => {
		const s = seriesFromSegments([
			{ startedAt: 0, endedAt: 50, state: 'active' },
			{ startedAt: 50, endedAt: null, state: 'standby' },
		]);
		expect(segmentAt(s, 10, 100)).toEqual({ startedAt: 0, endedAt: 50, state: 'active' });
		expect(segmentAt(s, 100, 100)).toEqual({ startedAt: 50, endedAt: null, state: 'standby' });
		expect(segmentAt(s, 101, 100)).toBeNull();
		expect(segmentAt(EMPTY_SERIES, 5, 10)).toBeNull();
	});

	test('windowStats: no evidence reads null, not 0%', () => {
		const s = seriesFromSegments([{ startedAt: 0, endedAt: null, state: 'unreadable' }]);
		expect(windowStats(s, { start: 0, end: 100 }, 100).asleepPct).toBeNull();
		expect(windowStats(EMPTY_SERIES, { start: 0, end: 100 }, 100).asleepPct).toBeNull();
	});

	test('windowStats: time before the history starts is not counted as awake', () => {
		const s = seriesFromSegments([{ startedAt: 50, endedAt: null, state: 'standby' }]);
		expect(windowStats(s, { start: 0, end: 100 }, 100).asleepPct).toBe(100);
	});

	test('appendChange copies rather than writing into a series a render may hold', () => {
		const s = seriesFromSegments([{ startedAt: 0, endedAt: null, state: 'active' }]);
		const next = appendChange(s, 10, 'standby');
		expect(next).not.toBe(s);
		expect(s.n).toBe(1);
		expect(stateAt(s, 20, 30)).toBe('active');
		expect(stateAt(next, 20, 30)).toBe('standby');
		expect(appendChange(next, 20, 'standby')).toBe(next);
	});

	test('a leading unknown is not stored', () => {
		const s = seriesFromSegments([
			{ startedAt: 0, endedAt: 10, state: 'unknown' },
			{ startedAt: 10, endedAt: null, state: 'idle' },
		]);
		expect(s.n).toBe(1);
		expect(s.s[0]).not.toBe(UNKNOWN);
	});
});

describe('speed', () => {
	test('30 days, 20 drives, ~400 changes a day: stats, fold and bands stay linear', () => {
		const DAY = 86_400_000;
		const now = 30 * DAY;
		const drives: StateSeries[] = Array.from({ length: 20 }, (_, d) => {
			const segs: TimelineSegment[] = [];
			const rand = rng(d + 1);
			let at = 0;
			let i = 0;
			while (at < now) {
				const len = Math.floor(rand() * (DAY / 100));
				segs.push({ startedAt: at, endedAt: at + len, state: i++ % 2 ? 'active' : 'standby' });
				at += len + 1;
			}
			segs[segs.length - 1]!.endedAt = null;
			return seriesFromSegments(segs);
		});
		const window = { start: 0, end: now };
		const pass = () => {
			const t0 = performance.now();
			for (const s of drives) windowStats(s, window, now);
			fleetAsleepPct(drives, window, now);
			for (let p = 0; p < 4; p++) quantizeBands(foldPool(drives.slice(p * 5, p * 5 + 5)), window, 1500, now);
			for (const s of drives) quantizeBands(s, window, 1500, now);
			return performance.now() - t0;
		};
		pass();
		// A guard against quadratic paths, not a benchmark: ~20ms alone. The headroom absorbs parallel suites (#632).
		expect(pass()).toBeLessThan(500);
	});
});
