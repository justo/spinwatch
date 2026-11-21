import { describe, it, expect } from 'vitest';
import { UNREADABLE_STATE, isUnreadable, POWER_STATE_BY_KEY } from '@spinwatch/shared';
import { paletteFor, isAwake, isAsleep, FALLBACK_STYLE } from './powerStatePalette';
import { seriesFromSegments, windowStats as seriesStats } from '../lib/stateSeries';
import type { TimelineSegment as Seg } from '@spinwatch/shared';
import type { TimeWindow } from '../lib/timeWindow';

const windowStats = (segments: Seg[], window: TimeWindow, now: number) =>
	seriesStats(seriesFromSegments(segments), window, now);

const H = 3_600_000;
const WINDOW = { start: 0, end: 4 * H };

describe('unreadable is neither awake nor asleep (#204)', () => {
	it('is not counted as asleep', () => {
		expect(isAsleep(UNREADABLE_STATE)).toBe(false);
	});

	// The half that is easy to get wrong: "not asleep" is not the same as
	// "awake", and claiming awake from a non-observation is the original bug
	// pointing the other way.
	it('is not counted as awake either', () => {
		expect(isAwake(UNREADABLE_STATE)).toBe(false);
	});

	it('carries no asleep flag in the registry', () => {
		expect(POWER_STATE_BY_KEY[UNREADABLE_STATE]?.asleep).toBeUndefined();
	});

	it('is recognised by isUnreadable, case-insensitively', () => {
		expect(isUnreadable('UNREADABLE')).toBe(true);
		expect(isUnreadable('unreadable')).toBe(true);
		expect(isUnreadable('sleep')).toBe(false);
		expect(isUnreadable(null)).toBe(false);
		expect(isUnreadable(undefined)).toBe(false);
	});
});

describe('unreadable leaves the asleep% denominator', () => {
	// Two hours asleep, two hours unreadable. The answer must be 100% — of the
	// time we could actually evidence, all of it was asleep. Counting the
	// unreadable half would report 50% and silently assert the drive was awake
	// for two hours nobody observed.
	it('does not dilute asleep% with time it could not read', () => {
		const stats = windowStats(
			[
				{ startedAt: 0, endedAt: 2 * H, state: 'sleep' },
				{ startedAt: 2 * H, endedAt: 4 * H, state: UNREADABLE_STATE },
			],
			WINDOW,
			4 * H,
		);
		expect(stats.asleepPct).toBe(100);
	});

	it('reports no wake for sleep → unreadable', () => {
		const stats = windowStats(
			[
				{ startedAt: 0, endedAt: 2 * H, state: 'sleep' },
				{ startedAt: 2 * H, endedAt: 4 * H, state: UNREADABLE_STATE },
			],
			WINDOW,
			4 * H,
		);
		expect(stats.wakes).toBe(0);
	});

	// The poller records no wake event here (#204), and every other surface counts wake events (#290).
	it('does not count a wake through an unreadable stretch', () => {
		const stats = windowStats(
			[
				{ startedAt: 0, endedAt: H, state: 'sleep' },
				{ startedAt: H, endedAt: 2 * H, state: UNREADABLE_STATE },
				{ startedAt: 2 * H, endedAt: 4 * H, state: 'active' },
			],
			WINDOW,
			4 * H,
		);
		expect(stats.wakes).toBe(0);
	});
});

describe('unreadable has its own colour', () => {
	it('resolves to a real style, not the fallback', () => {
		const style = paletteFor(UNREADABLE_STATE);
		expect(style).not.toBe(FALLBACK_STYLE);
		expect(style.fill).toMatch(/^#[0-9A-Fa-f]{6}$/);
	});

	// It must not be mistaken for NO DATA: one means "we were not watching",
	// the other means "we were watching and the drive would not say".
	it('is visually distinct from the no-data state', () => {
		expect(paletteFor(UNREADABLE_STATE).fill).not.toBe(paletteFor('unknown').fill);
	});
});
