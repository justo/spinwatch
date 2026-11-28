import { afterEach, describe, it, expect, vi } from 'vitest';
import {
	MIN,
	HOUR,
	DAY,
	MIN_SPAN,
	MAX_SPAN,
	makeScale,
	presetWindow,
	chooseStep,
	axisTicks,
	zoomWindow,
	panWindow,
	overscanWindow,
	rulerMarks,
} from './timeWindow';

describe('makeScale', () => {
	const scale = makeScale({ start: 0, end: 100 }, 200);
	it('maps time to pixels', () => {
		expect(scale.xOf(0)).toBe(0);
		expect(scale.xOf(50)).toBe(100);
		expect(scale.xOf(100)).toBe(200);
	});
	it('clamps out-of-window times', () => {
		expect(scale.xOf(-10)).toBe(0);
		expect(scale.xOf(200)).toBe(200);
	});
	it('inverts pixels to time', () => {
		expect(scale.timeAt(100)).toBe(50);
	});
});

describe('presetWindow', () => {
	it('builds a now-anchored window for a span preset', () => {
		expect(presetWindow('24h', 1_000 * DAY)).toEqual({ start: 1_000 * DAY - 24 * HOUR, end: 1_000 * DAY });
	});
	it('falls back to 24h for an unknown key', () => {
		const w = presetWindow('bogus', 24 * HOUR);
		expect(w.end - w.start).toBe(24 * HOUR);
	});
});

describe('chooseStep', () => {
	it('picks the smallest step >= ideal spacing', () => {
		expect(chooseStep(24 * HOUR, 6)).toBe(6 * HOUR); // ideal 4h → 6h
		expect(chooseStep(HOUR, 6)).toBe(10 * MIN); // ideal 10m → 10m
		expect(chooseStep(30 * DAY, 6)).toBe(7 * DAY); // ideal 5d → 7d
	});
});

describe('axisTicks', () => {
	it('returns ticks on the local six-hour boundaries within the window', () => {
		const start = new Date(2026, 0, 15, 1).getTime();
		const end = new Date(2026, 0, 16, 1).getTime();
		expect(axisTicks(start, end, 6).map(tick => tick.t)).toEqual([
			new Date(2026, 0, 15, 6).getTime(),
			new Date(2026, 0, 15, 12).getTime(),
			new Date(2026, 0, 15, 18).getTime(),
			new Date(2026, 0, 16).getTime(),
		]);
	});
});

describe('axisTicks in local time (#528)', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('lands on whole local hours in a half-hour zone', () => {
		vi.stubEnv('TZ', 'Asia/Kolkata');
		expect(new Date(Date.UTC(2026, 0, 1)).getMinutes()).toBe(30);
		const start = Date.UTC(2026, 10, 20, 0, 0);
		for (const tk of axisTicks(start, start + 24 * HOUR, 6)) {
			const d = new Date(tk.t);
			expect(d.getMinutes()).toBe(0);
			expect(d.getHours() % 6).toBe(0);
			expect(tk.major).toBe(d.getHours() === 0);
		}
	});

	it('puts day ticks on local midnight', () => {
		vi.stubEnv('TZ', 'America/New_York');
		const start = Date.UTC(2026, 10, 1);
		const ticks = axisTicks(start, start + 7 * DAY, 6);
		expect(ticks.length).toBeGreaterThan(0);
		for (const tk of ticks) {
			const d = new Date(tk.t);
			expect([d.getHours(), d.getMinutes()]).toEqual([0, 0]);
			expect(tk.major).toBe(true);
		}
	});

	it('steps wall-clock hours across a DST change', () => {
		vi.stubEnv('TZ', 'America/New_York');
		const start = Date.UTC(2026, 10, 1, 0);
		const hours = axisTicks(start, start + 24 * HOUR, 6).map(tk => new Date(tk.t).getHours());
		expect(hours.every(h => h % 6 === 0)).toBe(true);
	});
});

describe('axisTicks edge cases (#528)', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('keeps whole hours where DST skips midnight', () => {
		vi.stubEnv('TZ', 'America/Santiago');
		const start = new Date(2026, 8, 5, 22).getTime();
		const hours = axisTicks(start, start + 24 * HOUR, 6).map(tk => new Date(tk.t).getHours());
		expect(hours.length).toBeGreaterThan(0);
		expect(hours.every(h => h % 6 === 0 || h === 1)).toBe(true);
		expect(hours).toContain(6);
	});

	it('puts weekly ticks on Sundays', () => {
		vi.stubEnv('TZ', 'America/New_York');
		const start = new Date(2026, 8, 1).getTime();
		const ticks = axisTicks(start, start + 60 * DAY, 6);
		expect(ticks.length).toBeGreaterThan(0);
		for (const tk of ticks) expect(new Date(tk.t).getDay()).toBe(0);
	});

	it('returns nothing for a window that is not one', () => {
		expect(axisTicks(Number.NaN, HOUR)).toEqual([]);
		expect(axisTicks(0, Number.POSITIVE_INFINITY)).toEqual([]);
		expect(axisTicks(HOUR, 0)).toEqual([]);
		expect(axisTicks(1e16, 1e16 + HOUR)).toEqual([]);
	});

	it('finds ticks late in a day without missing any', () => {
		vi.stubEnv('TZ', 'America/New_York');
		const start = new Date(2026, 10, 1, 23, 7).getTime();
		const ticks = axisTicks(start, start + 30 * MIN, 6);
		expect(ticks.map(tk => new Date(tk.t).getMinutes())).toEqual(
			[10, 15, 20, 25, 30, 35].filter(m => m >= 10 && m <= 37),
		);
	});
});

describe('span limits', () => {
	it('orders MIN_SPAN below MAX_SPAN, both within sane bounds', () => {
		expect(MIN_SPAN).toBeGreaterThan(0);
		expect(MIN_SPAN).toBeLessThan(MAX_SPAN);
		expect(MIN_SPAN).toBeLessThanOrEqual(HOUR);
		expect(MAX_SPAN).toBeGreaterThanOrEqual(30 * DAY);
	});
});

describe('zoomWindow', () => {
	const limits = { min: MIN_SPAN, max: MAX_SPAN };
	const w = { start: 0, end: 24 * HOUR }; // span = 24h

	it('shrinks span by the factor when zooming in', () => {
		const z = zoomWindow(w, 12 * HOUR, 0.5, limits); // cursor at centre
		expect(z.end - z.start).toBe(12 * HOUR);
	});

	it('grows span by the factor when zooming out', () => {
		const z = zoomWindow(w, 12 * HOUR, 2, limits);
		expect(z.end - z.start).toBe(48 * HOUR);
	});

	it('keeps the cursor time anchored at its relative position', () => {
		const cursor = 6 * HOUR; // 25% from start
		const z = zoomWindow(w, cursor, 0.5, limits);
		const f = (cursor - z.start) / (z.end - z.start);
		expect(f).toBeCloseTo(0.25, 6);
	});

	it('pins the start when the cursor is at the start edge', () => {
		const z = zoomWindow(w, 0, 0.5, limits);
		expect(z.start).toBe(0);
	});

	it('clamps to MIN_SPAN when zooming in past the floor', () => {
		const z = zoomWindow(w, 12 * HOUR, 0.0001, limits);
		expect(z.end - z.start).toBe(MIN_SPAN);
	});

	it('clamps to MAX_SPAN when zooming out past the ceiling', () => {
		const z = zoomWindow(w, 12 * HOUR, 10_000, limits);
		expect(z.end - z.start).toBe(MAX_SPAN);
	});
});

describe('overscanWindow', () => {
	const w = { start: 0, end: 100 };
	it('expands the window by the factor on each side', () => {
		expect(overscanWindow(w, 0.5)).toEqual({ start: -50, end: 150 });
	});
	it('returns the window unchanged for factor 0', () => {
		expect(overscanWindow(w, 0)).toEqual(w);
	});
	it('keeps the centre fixed', () => {
		const o = overscanWindow(w, 0.25);
		expect((o.start + o.end) / 2).toBe(50);
	});
});

describe('panWindow', () => {
	const w = { start: 0, end: 24 * HOUR }; // 24h over 240px → 100px/hr-ish

	it('returns the window unchanged for zero delta', () => {
		expect(panWindow(w, 0, 240)).toEqual(w);
	});

	it('preserves span', () => {
		const p = panWindow(w, 60, 240);
		expect(p.end - p.start).toBe(24 * HOUR);
	});

	it('dragging content right (positive dx) moves the window earlier', () => {
		const p = panWindow(w, 120, 240); // half the width → half the span
		expect(p.start).toBe(-12 * HOUR);
		expect(p.end).toBe(12 * HOUR);
	});

	it('dragging content left (negative dx) moves the window later', () => {
		const p = panWindow(w, -120, 240);
		expect(p.start).toBe(12 * HOUR);
		expect(p.end).toBe(36 * HOUR);
	});
});

describe('rulerMarks', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});
	const at = (start: number, span: number, width: number) => {
		vi.stubEnv('TZ', 'UTC');
		return rulerMarks(start, start + span, width);
	};
	const START = Date.UTC(2026, 10, 20, 0, 0);

	it('subdivides an hour into minutes between the labelled ticks', () => {
		const marks = at(START, HOUR, 1540);
		const minutes = marks.map(m => (m.t - START) / MIN).sort((a, b) => a - b);
		expect(minutes).toEqual(Array.from({ length: 61 }, (_, i) => i));
		expect(marks.filter(m => m.level === 0).every(m => ((m.t - START) / MIN) % 5 === 0)).toBe(true);
	});

	it('subdivides a week of daily labels, with noon as the half step', () => {
		const marks = at(START, 7 * DAY, 770);
		expect(marks.every(m => (m.t - START) % (3 * HOUR) === 0)).toBe(true);
		expect(marks.find(m => m.t === START + DAY)?.level).toBe(0);
		const noon = marks.find(m => m.t === START + 12 * HOUR);
		expect(noon?.level).toBe(1);
	});

	it('marks ten-second steps at the zoom floor, with the half minute taller', () => {
		const marks = at(START, MIN_SPAN, 1540);
		expect(marks.every(m => (m.t - START) % (10 * 1000) === 0)).toBe(true);
		expect(marks.filter(m => m.level === 0).every(m => (m.t - START) % MIN === 0)).toBe(true);
		expect(marks.find(m => m.t === START + 30 * 1000)?.level).toBe(1);
	});

	it('keeps minor marks on the local ruler after the clocks change', () => {
		vi.stubEnv('TZ', 'America/New_York');
		const start = new Date(2026, 9, 30).getTime();
		const marks = rulerMarks(start, start + 7 * DAY, 770);
		expect(new Set(marks.map(m => m.t)).size).toBe(marks.length);
		expect(marks.every(m => new Date(m.t).getHours() % 3 === 0)).toBe(true);
		const noonAfterChange = new Date(2026, 10, 1, 12).getTime();
		expect(marks.find(m => m.t === noonAfterChange)?.level).toBe(1);
	});

	it('keeps sub-minute marks off a ruler labelled coarser than a minute', () => {
		const marks = at(START, 20 * MIN, 1540);
		expect(marks.every(m => (m.t - START) % MIN === 0)).toBe(true);
	});
});
