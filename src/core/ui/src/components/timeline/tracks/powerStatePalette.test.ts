import { describe, it, expect } from 'vitest';
import { POWER_STATES } from '@spinwatch/shared';
import type { TimelineSegment } from '@spinwatch/shared';
import { paletteFor, FALLBACK_STYLE } from './powerStatePalette';
import { seriesFromSegments, windowStats as seriesStats } from '../lib/stateSeries';
import type { TimelineSegment as Seg } from '@spinwatch/shared';
import type { TimeWindow } from '../lib/timeWindow';

const windowStats = (segments: Seg[], window: TimeWindow, now: number) =>
	seriesStats(seriesFromSegments(segments), window, now);

const seg = (startedAt: number, endedAt: number | null, state: string): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

describe('paletteFor', () => {
	it('resolves every registry state to a real colour', () => {
		for (const s of POWER_STATES) {
			expect(paletteFor(s.key).fill).toMatch(/^#[0-9A-Fa-f]{6}$/);
			expect(paletteFor(s.key).text).toMatch(/^#[0-9A-Fa-f]{6}$/);
		}
	});
	it('falls back for an unregistered key', () => {
		expect(paletteFor('plasma')).toBe(FALLBACK_STYLE);
	});
});

describe('windowStats', () => {
	const W = { start: 0, end: 100_000 };

	it('derives asleep% from the registry asleep flag', () => {
		// 0–40s active, 40s–now sleep → 60s of 100s asleep
		const segs = [seg(0, 40_000, 'active'), seg(40_000, null, 'sleep')];
		expect(windowStats(segs, W, 100_000).asleepPct).toBe(60);
	});

	it('excludes unknown coverage from the denominator', () => {
		// 0–50s sleep, 50s–now unknown → 50 / (100 − 50) = 100%
		const segs = [seg(0, 50_000, 'sleep'), seg(50_000, null, 'unknown')];
		expect(windowStats(segs, W, 100_000).asleepPct).toBe(100);
	});

	it('counts one wake per awake run entered from sleep', () => {
		const segs = [
			seg(0, 20_000, 'sleep'),
			seg(20_000, 40_000, 'active'),
			seg(40_000, 60_000, 'sleep'),
			seg(60_000, null, 'active'),
		];
		expect(windowStats(segs, W, 100_000).wakes).toBe(2);
	});

	it('does not count a run already awake when the window opens', () => {
		const segs = [seg(-50_000, 20_000, 'active'), seg(20_000, 40_000, 'sleep'), seg(40_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(1);
	});

	it('does not count a restart gap between two awake runs', () => {
		const segs = [seg(0, 20_000, 'active'), seg(20_000, 40_000, 'unknown'), seg(40_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(0);
	});

	// The poller records no wake across a gap or an unreadable stretch (#204), so neither does the timeline (#290).
	it('does not count a wake across a gap after sleep', () => {
		const segs = [seg(0, 20_000, 'sleep'), seg(20_000, 40_000, 'unknown'), seg(40_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(0);
	});

	it('does not count a wake across a gap before the window opens', () => {
		const segs = [seg(-50_000, -10_000, 'sleep'), seg(-10_000, 10_000, 'unknown'), seg(10_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(0);
	});

	it('counts a wake whose sleep began before the window', () => {
		const segs = [seg(-50_000, 10_000, 'sleep'), seg(10_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(1);
	});

	it('does not double-count an awake→awake transition (idle then active)', () => {
		const segs = [seg(0, 20_000, 'sleep'), seg(20_000, 40_000, 'idle'), seg(40_000, null, 'active')];
		expect(windowStats(segs, W, 100_000).wakes).toBe(1);
	});
});
