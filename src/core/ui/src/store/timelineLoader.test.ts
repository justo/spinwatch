import { describe, test, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { createTimelineSlice, type TimelineSlice, type TimelineDriveRef } from './timelineSlice';
import type { Coverage, DiskState } from '../api';

const getCoverage = vi.fn();
const getActivity = vi.fn();
const getDiskStates = vi.fn();
const getPlatterIo = vi.fn();

vi.mock('../api', () => ({
	api: {
		getCoverage: (...a: unknown[]) => getCoverage(...a),
		getActivity: (...a: unknown[]) => getActivity(...a),
		getDiskStates: (...a: unknown[]) => getDiskStates(...a),
		getPlatterIo: (...a: unknown[]) => getPlatterIo(...a),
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
	{ id: 1, key: 'SER-A', pool: 'tank', absentSince: null },
	{ id: 2, key: 'SER-B', pool: 'tank', absentSince: null },
	{ id: 3, key: 'SER-C', pool: 'pool2', absentSince: null },
];
const WINDOW = { start: 0, end: 100_000 };

// A controllable wall clock. The loader stamps `dataAsOf` from it at commit time,
// so driving it here is how we distinguish "the clock moved" from "a load landed".
let clock = 0;
const tickClockTo = (t: number) => {
	clock = t;
};

beforeEach(() => {
	vi.clearAllMocks();
	clock = 0;
	vi.spyOn(Date, 'now').mockImplementation(() => clock);
	getCoverage.mockResolvedValue([coverage(0, 100)]);
	getActivity.mockResolvedValue([]);
	getDiskStates.mockResolvedValue([state(0, 'ACTIVE')]);
	getPlatterIo.mockResolvedValue({ bucket_seconds: 60, step_seconds: 60, recorded_to: null, disks: [] });
});

describe('loadTimelineWindow', () => {
	test('commits every drive in a single store update', async () => {
		const store = makeStore();
		let commits = 0;
		store.subscribe((next, prev) => {
			if (next.history !== prev.history) commits++;
		});

		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		// The whole point of batching: all three drives' bars repaint together
		// rather than popping in one at a time as separate fetches resolve. The
		// platter lane commits on its own, so it can never hold these back.
		expect(commits).toBe(1);
		expect(Object.keys(store.getState().history).sort()).toEqual(['SER-A', 'SER-B', 'SER-C']);
	});

	test('fetches coverage once and activity once per pool, not once per drive', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		expect(getCoverage).toHaveBeenCalledTimes(1);
		expect(getActivity).toHaveBeenCalledTimes(2); // tank, pool2 — not 3 drives
		expect(getDiskStates).toHaveBeenCalledTimes(3);
	});

	test('maps each kind /activity serves to its bar', async () => {
		const store = makeStore();
		const wake = {
			type: 'wake',
			id: 7,
			pool: 'tank',
			first_event_at: 100,
			last_event_at: 100,
			raw_process_name: null,
			identity_id: null,
			container_id: null,
			container_name: null,
			dataset: null,
			read_count: 0,
			write_count: 0,
			confidence: 'high',
			known_cause: null,
			container_image: null,
			compose_project: null,
			compose_service: null,
			scheduled: null,
		};
		getActivity.mockImplementation((p: { pool: string }) =>
			Promise.resolve(
				p.pool !== 'tank'
					? []
					: [
							{ type: 'maintenance', id: 1, pool: 'tank', kind: 'scrub', started_at: 10, ended_at: 20, woke_disk: 0 },
							{ ...wake, source: 'txg', process_name: 'ZFS txg sync', detail: 'txg 9 · 4 KiB flushed' },
							{ ...wake, id: 8, source: 'file', process_name: 'jellyfin', identity_id: 3, detail: null },
						],
			),
		);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		const [span, txg, file] = store.getState().activityByPool.tank!;
		expect(span).toMatchObject({ kind: 'maintenance', operation: 'scrub', startedAt: 10_000 });
		expect(txg).toMatchObject({
			kind: 'cause',
			source: 'txg',
			name: 'ZFS txg sync',
			detail: 'txg 9 · 4 KiB flushed',
			wokeDisk: true,
			startedAt: 100_000,
		});
		expect(file).toMatchObject({ process: 'jellyfin', identityId: 3, wokeDisk: true, fromWake: true });
		expect(file).not.toHaveProperty('kind');
	});

	test('stamps dataAsOf from the clock at commit time', async () => {
		const store = makeStore();
		tickClockTo(5_000_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().dataAsOf).toBe(5_000_000);
	});

	test('a window-change load advances the marker even with no clock tick behind it', async () => {
		// The regression: pans and zooms refire the load off a window change, not off
		// the render tick. When `asOf` was the caller's tick, those loads passed a value
		// the marker had already consumed, so `Math.max` was a no-op — the bars jumped
		// to live data and the now-marker sat still until the next 30s tick.
		const store = makeStore();
		tickClockTo(1_000_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().dataAsOf).toBe(1_000_000);

		// 40s pass, then the user zooms. No tick has fired; only the window changed.
		tickClockTo(1_040_000);
		await store.getState().loadTimelineWindow(DRIVES, { start: 50_000, end: 100_000 });
		expect(store.getState().dataAsOf).toBe(1_040_000);
	});

	test('never rewinds the marker', async () => {
		const store = makeStore();
		tickClockTo(5_000_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		// A load for an older window (a pan into the past) must not rewind the marker.
		tickClockTo(4_000_000);
		await store.getState().loadTimelineWindow(DRIVES, { start: 0, end: 1000 });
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
		tickClockTo(1_000);
		const slow = store.getState().loadTimelineWindow([DRIVES[0]], WINDOW);
		tickClockTo(2_000);
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW);
		expect(store.getState().dataAsOf).toBe(2_000);

		tickClockTo(3_000);
		releaseSlow([state(0, 'STANDBY_Z')]);
		await slow;

		expect(store.getState().dataAsOf).toBe(2_000);
		expect(store.getState().history['SER-A'].segments[0].state).toBe('active');
	});

	test('a failed load still advances the clock so the marker does not freeze', async () => {
		const store = makeStore();
		getCoverage.mockRejectedValueOnce(new Error('unreachable'));

		tickClockTo(9_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		expect(store.getState().dataAsOf).toBe(9_000);
		expect(store.getState().history).toEqual({});
	});

	test('asks for no activity on behalf of a pool-less drive', async () => {
		const store = makeStore();
		// io_sessions are recorded per pool and the sampler drops IO that resolves to
		// no pool, so there is nothing to ask for — and asking under a placeholder
		// name would filter `s.pool = 'Unknown'` and match nothing anyway.
		await store.getState().loadTimelineWindow([{ id: 9, key: 'SER-Z', pool: null, absentSince: null }], WINDOW);

		expect(getActivity).not.toHaveBeenCalled();
		expect(getDiskStates).toHaveBeenCalledTimes(1); // its power history still loads
		expect(store.getState().history['SER-Z']).toBeDefined();
		expect(store.getState().activityByPool).toEqual({});
	});

	test('no drives — no requests', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([], WINDOW);
		expect(getCoverage).not.toHaveBeenCalled();
	});

	test('keys platter I/O by drive, in ms, once for every drive (#402)', async () => {
		getPlatterIo.mockResolvedValue({
			bucket_seconds: 60,
			step_seconds: 120,
			recorded_to: 600,
			disks: [
				{
					disk_id: 2,
					steps: [{ at: 60, reads: 1, writes: 2, sectors_read: 8, sectors_written: 16, measured: 2, reset: 0 }],
				},
			],
		});
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		expect(getPlatterIo).toHaveBeenCalledTimes(1);
		const byDrive = store.getState().platterIoByDrive;
		expect(byDrive['SER-B']).toEqual({
			stepMs: 120_000,
			bucketMs: 60_000,
			recordedTo: 600_000,
			points: [{ at: 60_000, reads: 1, writes: 2, sectorsRead: 8, sectorsWritten: 16, measured: 2, reset: 0 }],
		});
		// Nothing recorded in the window is an empty lane, not a stale one.
		expect(byDrive['SER-A']).toEqual({ stepMs: 120_000, bucketMs: 60_000, recordedTo: 600_000, points: [] });
	});

	test('asks for the platter lane at the resolution of what is on screen', async () => {
		const store = makeStore();
		// Fetching a week to now, looking at one hour of it.
		await store
			.getState()
			.loadTimelineWindow(DRIVES, { start: 0, end: 7 * 86_400_000 }, { start: 3_600_000, end: 7_200_000 });
		expect(getPlatterIo).toHaveBeenCalledWith({ from: 1800, to: 9000, span: 3600 }, expect.anything());
	});

	test('a slow platter read neither delays nor holds back the power bars', async () => {
		let resolvePlatter!: (v: unknown) => void;
		getPlatterIo.mockReturnValue(new Promise(r => (resolvePlatter = r)));
		const store = makeStore();
		const done = store.getState().loadTimelineWindow(DRIVES, WINDOW);
		await vi.waitFor(() => expect(store.getState().history['SER-A']).toBeDefined());
		expect(store.getState().platterIoByDrive).toEqual({});

		resolvePlatter({ bucket_seconds: 60, step_seconds: 60, recorded_to: null, disks: [] });
		await done;
		expect(store.getState().platterIoByDrive['SER-A']).toBeDefined();
	});

	test('a failed platter read still paints the power bars', async () => {
		getPlatterIo.mockRejectedValue(new Error('500'));
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().history['SER-A']).toBeDefined();
		expect(store.getState().platterIoByDrive).toEqual({});
	});

	test('a platter body of the wrong shape still paints the power bars', async () => {
		getPlatterIo.mockResolvedValue([]);
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().history['SER-A']).toBeDefined();
		expect(store.getState().platterIoByDrive).toEqual({});
	});
});

describe('applyLiveState', () => {
	test('extends the drive bar and steps the clock in the same commit', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW);

		let commits = 0;
		store.subscribe(() => commits++);
		store.getState().applyLiveState('SER-A', 150_000, 'STANDBY_Z');

		expect(commits).toBe(1);
		expect(store.getState().dataAsOf).toBe(150_000);
		expect(store.getState().history['SER-A'].segments).toEqual([
			{ startedAt: 0, endedAt: 150_000, state: 'active' },
			{ startedAt: 150_000, endedAt: null, state: 'standby' },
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
