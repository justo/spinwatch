import { describe, it, expect } from 'vitest';
import { UNSUPPORTED_STATE, UNREADABLE_STATE, POWER_STATE_BY_KEY } from '@spinwatch/shared';
import { paletteFor, isAwake, isAsleep, FALLBACK_STYLE } from './powerStatePalette';
import { seriesFromSegments, windowStats as seriesStats, fleetAsleepPct as seriesFleet } from '../lib/stateSeries';
import type { TimelineSegment as Seg } from '@spinwatch/shared';
import type { TimeWindow } from '../lib/timeWindow';

const windowStats = (segments: Seg[], window: TimeWindow, now: number) =>
	seriesStats(seriesFromSegments(segments), window, now);
const fleetAsleepPct = (lists: Seg[][], window: TimeWindow, now: number) =>
	seriesFleet(lists.map(seriesFromSegments), window, now);

const H = 3_600_000;
const WINDOW = { start: 0, end: 4 * H };

describe('unsupported is neither awake nor asleep (#356)', () => {
	it('is counted as neither', () => {
		expect(isAsleep(UNSUPPORTED_STATE)).toBe(false);
		expect(isAwake(UNSUPPORTED_STATE)).toBe(false);
		expect(POWER_STATE_BY_KEY[UNSUPPORTED_STATE]?.asleep).toBeUndefined();
	});

	it('claims no asleep share and fires no wake', () => {
		const stats = windowStats(
			[
				{ startedAt: 0, endedAt: 2 * H, state: 'sleep' },
				{ startedAt: 2 * H, endedAt: 4 * H, state: UNSUPPORTED_STATE },
			],
			WINDOW,
			4 * H,
		);
		expect(stats).toEqual({ asleepPct: null, wakes: 0 });
	});

	it('adds nothing to the fleet figure', () => {
		const sas = [{ startedAt: 0, endedAt: null, state: UNSUPPORTED_STATE }];
		expect(fleetAsleepPct([sas], WINDOW, 4 * H)).toBeNull();
		expect(fleetAsleepPct([sas, [{ startedAt: 0, endedAt: null, state: 'sleep' }]], WINDOW, 4 * H)).toBe(100);
	});
});

describe('unsupported has its own neutral colour', () => {
	it('resolves to a real style distinct from asleep, no-data and unreadable', () => {
		const fill = paletteFor(UNSUPPORTED_STATE).fill;
		expect(paletteFor(UNSUPPORTED_STATE)).not.toBe(FALLBACK_STYLE);
		for (const other of ['standby', 'sleep', 'unknown', UNREADABLE_STATE]) {
			expect(fill).not.toBe(paletteFor(other).fill);
		}
	});
});
