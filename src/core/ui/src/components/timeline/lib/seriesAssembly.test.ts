import { describe, it, expect } from 'vitest';
import { UNKNOWN_STATE, rawToTimelineState } from '@spinwatch/shared';
import type { TimelineSegment } from '@spinwatch/shared';
import { codeOf, seriesFromTiles, seriesToSegments } from './stateSeries';

const seg = (startedAt: number, endedAt: number | null, state: TimelineSegment['state']): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

// One open tile from 0 holding these raw rows (seconds), as #462 serves them.
function fromRows(rows: [number, string][], coverage: [number, number][], absentSince?: number | null) {
	const t: number[] = [];
	const s: number[] = [];
	for (const [at, raw] of rows) {
		const code = codeOf(rawToTimelineState(raw));
		if (s.at(-1) === code) continue;
		t.push(at * 1000);
		s.push(code);
	}
	return seriesToSegments(
		seriesFromTiles({
			from: 0,
			tileMs: 3_600_000,
			tiles: [{ start: null, t, s, truncated: false }],
			coverage: coverage.map(([a, b]) => [a * 1000, b * 1000] as const),
			open: true,
			absentSince,
		}),
	);
}
const ALWAYS: [number, number][] = [[0, 3600]];

describe('rawToTimelineState', () => {
	it('keeps disabled monitoring as NO DATA despite its stored unreadable tier', () => {
		expect(rawToTimelineState('UNMONITORED', 'unreadable')).toBe(UNKNOWN_STATE);
		expect(rawToTimelineState('UNREADABLE', 'unreadable')).toBe('unreadable');
		expect(rawToTimelineState('UNKNOWN 0x7f', 'unreadable')).toBe('unreadable');
	});
	it('maps raw power modes to drawn states', () => {
		expect(rawToTimelineState('ACTIVE')).toBe('active');
		expect(rawToTimelineState('IDLE_B')).toBe('idle');
		// Reduced RPM, not asleep: its own level.
		expect(rawToTimelineState('IDLE_C')).toBe('idle_c');
		expect(rawToTimelineState('STANDBY_Y')).toBe('idle_c');
		expect(rawToTimelineState('STANDBY')).toBe('standby');
		expect(rawToTimelineState('STANDBY_Z')).toBe('standby');
		expect(rawToTimelineState('SLEEP')).toBe('sleep');
		expect(rawToTimelineState('WHATEVER')).toBe('unknown');
	});

	it('reads only its own keys, never one inherited from Object', () => {
		expect(rawToTimelineState('constructor')).toBe(UNKNOWN_STATE);
		expect(rawToTimelineState('toString')).toBe(UNKNOWN_STATE);
	});
});

// Regression for #204: UNREADABLE must not fall through to the `unknown`
// fallback, or the timeline shows "monitoring agent offline" for a drive
// SpinWatch was watching perfectly well.
describe('unreadable raw states (#204)', () => {
	it('maps UNREADABLE to its own timeline state, not the no-data fallback', () => {
		expect(rawToTimelineState('UNREADABLE')).toBe('unreadable');
	});
	it('maps UNSUPPORTED (#356) to its own state, not the no-data fallback', () => {
		expect(rawToTimelineState('UNSUPPORTED')).toBe('unsupported');
	});
	it('maps raw UNKNOWN (#396) to unreadable, matching its hdddb tier', () => {
		expect(rawToTimelineState('UNKNOWN')).toBe('unreadable');
	});
});

describe('assembly · a drive that is no longer there (#286)', () => {
	it('caps the open tail at the last sighting and hatches the rest', () => {
		expect(fromRows([[0, 'ACTIVE']], ALWAYS, 40_000)).toEqual([seg(0, 40_000, 'active'), seg(40_000, null, 'unknown')]);
	});

	it('leaves a drive that is still reported untouched', () => {
		expect(fromRows([[0, 'ACTIVE']], ALWAYS)).toEqual([seg(0, null, 'active')]);
		expect(fromRows([[0, 'ACTIVE']], [[0, 7200]], null)).toEqual([seg(0, null, 'active')]);
	});

	it('a sighting older than the last change leaves that change no width', () => {
		// last_seen_at can predate the final transition: the drive answered the
		// tick that recorded its state and was gone before the next one.
		expect(fromRows([[50, 'STANDBY_Z']], ALWAYS, 10_000)).toEqual([]);
	});

	it('still carves daemon-coverage gaps out of what is left', () => {
		expect(fromRows([[0, 'ACTIVE']], [[0, 20]], 40_000)).toEqual([
			seg(0, 20_000, 'active'),
			seg(20_000, null, 'unknown'),
		]);
	});
});

describe('assembly', () => {
	it('is empty for no states', () => {
		expect(fromRows([], ALWAYS)).toEqual([]);
	});
	it('spans each state to the next, in ms, leaving the last ongoing', () => {
		expect(
			fromRows(
				[
					[0, 'ACTIVE'],
					[50, 'STANDBY_Z'],
				],
				[[0, 7200]],
			),
		).toEqual([seg(0, 50_000, 'active'), seg(50_000, null, 'standby')]);
	});
	it('marks an uncovered stretch unknown', () => {
		expect(fromRows([[0, 'ACTIVE']], [[0, 40]])).toEqual([seg(0, 40_000, 'active'), seg(40_000, null, 'unknown')]);
	});
	it('collapses raw modes that draw alike', () => {
		expect(
			fromRows(
				[
					[0, 'IDLE_A'],
					[30, 'IDLE_B'],
					[60, 'IDLE_A'],
				],
				[[0, 7200]],
			),
		).toEqual([seg(0, null, 'idle')]);
	});
});
