import { describe, it, expect } from 'vitest';
import { UNKNOWN_STATE } from '@spinwatch/shared';
import { rawToTimelineState, buildSegments, appendLiveSegment } from './segments';
import type { TimelineSegment } from '@spinwatch/shared';
import type { DiskState, Coverage } from '../../../api';

const st = (recorded_at: number, raw_state: string): DiskState => ({
	id: 0,
	disk_id: 1,
	raw_state,
	tier: 'spinning',
	recorded_at,
});
const cov = (started_at: number, effective_end: number): Coverage => ({
	id: 0,
	started_at,
	last_seen_at: effective_end,
	ended_at: effective_end,
	effective_end,
});

describe('rawToTimelineState', () => {
	it('maps raw power modes to the 5-state model', () => {
		expect(rawToTimelineState('ACTIVE')).toBe('active');
		expect(rawToTimelineState('IDLE_B')).toBe('idle');
		// IDLE_C is still spinning (reduced RPM), so it must not land in an
		// asleep:true state; every STANDBY spelling is one spun-down condition,
		// and `sleep` is ATA SLEEP alone.
		expect(rawToTimelineState('IDLE_C')).toBe('idle_c');
		expect(rawToTimelineState('STANDBY')).toBe('standby');
		expect(rawToTimelineState('STANDBY_Y')).toBe('standby');
		expect(rawToTimelineState('STANDBY_Z')).toBe('standby');
		expect(rawToTimelineState('SLEEP')).toBe('sleep');
		expect(rawToTimelineState('SLEEP')).toBe('sleep');
		expect(rawToTimelineState('WHATEVER')).toBe('unknown');
	});
});

describe('buildSegments · a drive that is no longer there', () => {
	// The bug this guards: a pulled drive's last state is held open (endedAt
	// null, drawn to now), so the timeline painted a solid band across a day the
	// drive spent on a shelf, and that invented time fed asleep% (#286).
	it('caps the open tail at the last sighting and hatches the rest', () => {
		const out = buildSegments([st(0, 'ACTIVE')], [], 100_000, 40_000);

		expect(out).toEqual([
			{ startedAt: 0, endedAt: 40_000, state: 'active' },
			{ startedAt: 40_000, endedAt: null, state: UNKNOWN_STATE },
		]);
	});

	it('leaves a drive that is still reported untouched', () => {
		expect(buildSegments([st(0, 'ACTIVE')], [], 100_000)).toEqual([{ startedAt: 0, endedAt: null, state: 'active' }]);
		expect(buildSegments([st(0, 'ACTIVE')], [], 100_000, null)).toEqual([
			{ startedAt: 0, endedAt: null, state: 'active' },
		]);
	});

	it('never mints a segment that ends before it begins', () => {
		// last_seen_at can predate the final transition: the drive answered the
		// tick that recorded its state and was gone before the next one.
		const out = buildSegments([st(50, 'STANDBY_Z')], [], 100_000, 10_000);

		expect(out).toEqual([
			{ startedAt: 50_000, endedAt: 50_000, state: 'standby' },
			{ startedAt: 50_000, endedAt: null, state: UNKNOWN_STATE },
		]);
	});

	it('still carves daemon-coverage gaps out of what is left', () => {
		const out = buildSegments([st(0, 'ACTIVE')], [cov(0, 20)], 100_000, 40_000);

		// Covered [0,20s] paints the real state; [20s,40s] is downtime and
		// [40s,→] is the drive's absence. Both read as no-data.
		expect(out).toEqual([
			{ startedAt: 0, endedAt: 20_000, state: 'active' },
			{ startedAt: 20_000, endedAt: 40_000, state: UNKNOWN_STATE },
			{ startedAt: 40_000, endedAt: null, state: UNKNOWN_STATE },
		]);
	});
});

describe('buildSegments', () => {
	it('returns empty for no states', () => {
		expect(buildSegments([], [], 100_000)).toEqual([]);
	});
	it('spans each state to the next, in ms, leaving the last ongoing', () => {
		// states at t=0s and t=50s; now=100s
		const out = buildSegments([st(0, 'ACTIVE'), st(50, 'STANDBY_Z')], [cov(0, 100)], 100_000);
		expect(out).toEqual([
			{ startedAt: 0, endedAt: 50_000, state: 'active' },
			{ startedAt: 50_000, endedAt: null, state: 'standby' },
		]);
	});
	it('inserts an unknown segment over an uncovered gap', () => {
		// one state at t=0s; coverage only [0,40s]; now=100s → [40s,100s] is unknown
		const out = buildSegments([st(0, 'ACTIVE')], [cov(0, 40)], 100_000);
		expect(out).toEqual([
			{ startedAt: 0, endedAt: 40_000, state: 'active' },
			{ startedAt: 40_000, endedAt: null, state: 'unknown' },
		]);
	});
});

describe('appendLiveSegment', () => {
	const seg = (startedAt: number, endedAt: number | null, state: TimelineSegment['state']): TimelineSegment => ({
		startedAt,
		endedAt,
		state,
	});

	it('closes the open segment and opens the new state', () => {
		const out = appendLiveSegment([seg(0, null, 'active')], 50_000, 'sleep');
		expect(out).toEqual([seg(0, 50_000, 'active'), seg(50_000, null, 'sleep')]);
	});

	it('replaces the speculative unknown tail rather than stacking on it', () => {
		// What buildSegments paints between the last coverage heartbeat and the
		// window edge: an unknown band. A live event at 60s is better evidence.
		const built = [seg(0, 40_000, 'active'), seg(40_000, null, 'unknown')];
		expect(appendLiveSegment(built, 60_000, 'sleep')).toEqual([
			seg(0, 40_000, 'active'),
			seg(40_000, 60_000, 'unknown'),
			seg(60_000, null, 'sleep'),
		]);
	});

	it('re-opens the tail instead of splitting a band when the state is unchanged', () => {
		const out = appendLiveSegment([seg(0, 40_000, 'active'), seg(40_000, 50_000, 'active')], 60_000, 'active');
		expect(out).toEqual([seg(0, 40_000, 'active'), seg(40_000, null, 'active')]);
	});

	it('drops segments that start after the event', () => {
		const built = [seg(0, 40_000, 'active'), seg(40_000, null, 'unknown')];
		expect(appendLiveSegment(built, 40_000, 'sleep')).toEqual([seg(0, 40_000, 'active'), seg(40_000, null, 'sleep')]);
	});

	it('ignores an event older than everything held, rather than truncating history', () => {
		const built = [seg(10_000, null, 'active')];
		expect(appendLiveSegment(built, 5_000, 'sleep')).toBe(built);
	});

	it('seeds an empty history with the event', () => {
		expect(appendLiveSegment([], 50_000, 'active')).toEqual([seg(50_000, null, 'active')]);
	});
});

// Regression for #204: UNREADABLE must not fall through to the `unknown`
// fallback. Both would render, so a unit test on the palette alone passes
// while the timeline silently shows "monitoring agent offline" for a drive
// SpinWatch was watching perfectly well.
describe('unreadable raw states (#204)', () => {
	it('maps UNREADABLE to its own timeline state, not the no-data fallback', () => {
		expect(rawToTimelineState('UNREADABLE')).toBe('unreadable');
		expect(rawToTimelineState('UNREADABLE')).not.toBe(UNKNOWN_STATE);
	});

	it('maps UNSUPPORTED (#356) to its own state, not the no-data fallback', () => {
		expect(rawToTimelineState('UNSUPPORTED')).toBe('unsupported');
	});

	it('maps raw UNKNOWN (#396) to unreadable, matching its hdddb tier', () => {
		expect(rawToTimelineState('UNKNOWN')).toBe('unreadable');
	});

	it('still falls back for a genuinely unrecognised state', () => {
		expect(rawToTimelineState('SOMETHING_NEW')).toBe(UNKNOWN_STATE);
	});
});
