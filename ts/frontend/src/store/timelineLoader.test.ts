import { describe, test, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { createTimelineSlice, type TimelineSlice, type TimelineDriveRef } from './timelineSlice';
import type { Coverage, DiskState } from '../api';

const getCoverage = vi.fn();
const getActivity = vi.fn();
const getDiskStates = vi.fn();
const getEvents = vi.fn();

vi.mock('../api', () => ({
	api: {
		getCoverage: (...a: unknown[]) => getCoverage(...a),
		getActivity: (...a: unknown[]) => getActivity(...a),
		getDiskStates: (...a: unknown[]) => getDiskStates(...a),
		getEvents: (...a: unknown[]) => getEvents(...a),
	},
}));

const makeStore = () => create<TimelineSlice>()((...a) => createTimelineSlice(...a));

const state = (recorded_at: number, raw_state: string): DiskState => ({
	id: 0,
	disk_id: 1,
	raw_state,
	tier: 'spinning',
	recorded_at,
});
const coverage = (started_at: number, effective_end: number): Coverage => ({
	id: 0,
	started_at,
	last_seen_at: effective_end,
	ended_at: null,
	effective_end,
});

const DRIVES: TimelineDriveRef[] = [
	{ id: 1, key: 'SER-A', pool: 'tank' },
	{ id: 2, key: 'SER-B', pool: 'tank' },
	{ id: 3, key: 'SER-C', pool: 'pool2' },
];
const WINDOW = { start: 0, end: 100_000 };

beforeEach(() => {
	vi.clearAllMocks();
	// dataAsOf seeds from Date.now() at store creation; pin it to the epoch so the
	// small, readable timestamps below are genuinely "later" than the seed.
	vi.spyOn(Date, 'now').mockReturnValue(0);
	getCoverage.mockResolvedValue([coverage(0, 100)]);
	getActivity.mockResolvedValue([]);
	getDiskStates.mockResolvedValue([state(0, 'ACTIVE')]);
	getEvents.mockResolvedValue([]);
});

describe('loadTimelineWindow', () => {
	test('commits every drive in a single store update', async () => {
		const store = makeStore();
		let commits = 0;
		store.subscribe(() => commits++);

		await store.getState().loadTimelineWindow(DRIVES, WINDOW, 100_000);

		// The whole point of batching: all three drives' bars repaint together
		// rather than popping in one at a time as separate fetches resolve.
		expect(commits).toBe(1);
		expect(Object.keys(store.getState().history).sort()).toEqual(['SER-A', 'SER-B', 'SER-C']);
	});

	test('fetches coverage once and activity once per pool, not once per drive', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW, 100_000);

		expect(getCoverage).toHaveBeenCalledTimes(1);
		expect(getActivity).toHaveBeenCalledTimes(2); // tank, pool2 — not 3 drives
		expect(getDiskStates).toHaveBeenCalledTimes(3);
	});

	test('advances dataAsOf to the requested instant, never backwards', async () => {
		const store = makeStore();

		await store.getState().loadTimelineWindow(DRIVES, WINDOW, 5_000_000);
		expect(store.getState().dataAsOf).toBe(5_000_000);

		// A load for an older window (a pan into the past) must not rewind the marker.
		await store.getState().loadTimelineWindow(DRIVES, { start: 0, end: 1000 }, 1_000_000);
		expect(store.getState().dataAsOf).toBe(5_000_000);
	});

	test('a superseded load cannot clobber the newer one it lost the race to', async () => {
		const store = makeStore();
		let releaseSlow!: (v: DiskState[]) => void;
		getDiskStates.mockReturnValueOnce(
			new Promise<DiskState[]>(res => {
				releaseSlow = res;
			}),
		);

		// Slow first load (the window the user already left), fast second load.
		const slow = store.getState().loadTimelineWindow([DRIVES[0]], WINDOW, 1_000);
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW, 2_000);
		expect(store.getState().dataAsOf).toBe(2_000);

		releaseSlow([state(0, 'STANDBY_Z')]);
		await slow;

		expect(store.getState().dataAsOf).toBe(2_000);
		expect(store.getState().history['SER-A'].segments[0].state).toBe('active');
	});

	test('a failed load still advances the clock so the marker does not freeze', async () => {
		const store = makeStore();
		getCoverage.mockRejectedValueOnce(new Error('unreachable'));

		await store.getState().loadTimelineWindow(DRIVES, WINDOW, 9_000);

		expect(store.getState().dataAsOf).toBe(9_000);
		expect(store.getState().history).toEqual({});
	});

	test('asks for no activity on behalf of a pool-less drive', async () => {
		const store = makeStore();
		// io_sessions are recorded per pool and the sampler drops IO that resolves to
		// no pool, so there is nothing to ask for — and asking under a placeholder
		// name would filter `s.pool = 'Unknown'` and match nothing anyway.
		await store.getState().loadTimelineWindow([{ id: 9, key: 'SER-Z', pool: null }], WINDOW, 100_000);

		expect(getActivity).not.toHaveBeenCalled();
		expect(getDiskStates).toHaveBeenCalledTimes(1); // its power history still loads
		expect(store.getState().history['SER-Z']).toBeDefined();
		expect(store.getState().activityByPool).toEqual({});
	});

	test('no drives — no requests', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([], WINDOW, 1_000);
		expect(getCoverage).not.toHaveBeenCalled();
	});
});

describe('applyLiveState', () => {
	test('extends the drive bar and steps the clock in the same commit', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW, 100_000);

		let commits = 0;
		store.subscribe(() => commits++);
		store.getState().applyLiveState('SER-A', 150_000, 'STANDBY_Z');

		expect(commits).toBe(1);
		expect(store.getState().dataAsOf).toBe(150_000);
		expect(store.getState().history['SER-A'].segments).toEqual([
			{ startedAt: 0, endedAt: 150_000, state: 'active' },
			{ startedAt: 150_000, endedAt: null, state: 'sleep' },
		]);
	});

	test('ignores a drive with no history loaded yet', () => {
		const store = makeStore();
		const before = store.getState().dataAsOf;
		store.getState().applyLiveState('SER-NOPE', 150_000, 'ACTIVE');
		expect(store.getState().history).toEqual({});
		expect(store.getState().dataAsOf).toBe(before);
	});
});
