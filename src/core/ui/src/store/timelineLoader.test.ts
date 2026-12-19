import { describe, test, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import type { TimelineStatesResponse } from '@spinwatch/shared';
import { createTimelineSlice, TILE_SECONDS, type TimelineSlice, type TimelineDriveRef } from './timelineSlice';
import { sessionFromDatum } from '../components/timeline/lib/processSelection';
import { seriesToSegments, stateAt } from '../components/timeline/lib/stateSeries';

const getActivity = vi.fn();
const getStateTiles = vi.fn();
const getPlatterIo = vi.fn();
const getTimelineWakes = vi.fn();

vi.mock('../api', () => ({
	api: {
		getActivity: (...a: unknown[]) => getActivity(...a),
		getStateTiles: (...a: unknown[]) => getStateTiles(...a),
		getPlatterIo: (...a: unknown[]) => getPlatterIo(...a),
		getTimelineWakes: (...a: unknown[]) => getTimelineWakes(...a),
	},
}));

const makeStore = () => create<TimelineSlice>()((...a) => createTimelineSlice(...a));

// What #462 serves for a request: every tile fully covered, every disk holding
// `held` throughout, the whole run live. The code table is deliberately not the
// client's order, so a test passes only if codes are mapped through it.
const STATES = ['standby', 'active', 'unknown', 'idle'];
function tilesFor(
	q: { disks: number[]; from: number; to: number; tile: number },
	held = 'active',
): TimelineStatesResponse {
	const tiles = [];
	for (let from = q.from; from < q.to; from += q.tile) {
		tiles.push({
			from,
			coverage: [[0, q.tile]] as [number, number][],
			disks: Object.fromEntries(
				q.disks.map(id => [String(id), { start: STATES.indexOf(held), t: [], s: [], truncated: false }]),
			),
		});
	}
	return { epoch: 'e:0', now: 0, settled_to: -1, tile: q.tile, states: STATES, tiles };
}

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
	getActivity.mockResolvedValue([]);
	getStateTiles.mockImplementation(async q => tilesFor(q));
	getPlatterIo.mockResolvedValue({ bucket_seconds: 60, step_seconds: 60, recorded_to: null, disks: [] });
	getTimelineWakes.mockResolvedValue([]);
});

describe('loadTimelineWindow', () => {
	test('retains live history after a failed refresh and retries immediately on request', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		tickClockTo(20_000);
		getStateTiles.mockRejectedValueOnce(new Error('offline'));
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState()).toMatchObject({ timelineError: true, timelineStale: true });
		expect(stateAt(store.getState().stateSeries['SER-A']!, 1000, Infinity)).toBe('active');

		store.getState().retryTimeline();
		getStateTiles.mockImplementation(async q => tilesFor(q, 'standby'));
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().timelineError).toBe(false);
		expect(stateAt(store.getState().stateSeries['SER-A']!, 1000, Infinity)).toBe('standby');
	});

	test('commits every drive in a single store update', async () => {
		const store = makeStore();
		let commits = 0;
		store.subscribe((next, prev) => {
			if (next.stateSeries !== prev.stateSeries) commits++;
		});

		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		// The whole point of batching: all three drives' bars repaint together
		// rather than popping in one at a time as separate fetches resolve. The
		// platter lane commits on its own, so it can never hold these back.
		expect(commits).toBe(1);
		expect(Object.keys(store.getState().stateSeries).sort()).toEqual(['SER-A', 'SER-B', 'SER-C']);
	});

	test('fetches states once for every drive and activity once per pool, not once per drive', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		expect(getStateTiles).toHaveBeenCalledTimes(1);
		expect(getStateTiles).toHaveBeenCalledWith(
			{ disks: [1, 2, 3], from: 0, to: TILE_SECONDS, tile: TILE_SECONDS },
			expect.anything(),
		);
		expect(getActivity).toHaveBeenCalledTimes(2); // tank, pool2 — not 3 drives
	});

	test('asks for tile-aligned runs of at most 8 tiles, newest first, each tile once', async () => {
		const store = makeStore();
		const start = 5 * TILE_SECONDS * 1000 + 123;
		tickClockTo(start + 40 * TILE_SECONDS * 1000);
		await store.getState().loadTimelineWindow(DRIVES, { start, end: start + 40 * TILE_SECONDS * 1000 });
		const runs = getStateTiles.mock.calls.map(c => c[0] as { from: number; to: number });
		expect(runs[0]).toMatchObject({ to: 46 * TILE_SECONDS });
		const tiles = runs.flatMap(r => {
			expect((r.to - r.from) / TILE_SECONDS).toBeLessThanOrEqual(8);
			return Array.from({ length: (r.to - r.from) / TILE_SECONDS }, (_, i) => r.from / TILE_SECONDS + i);
		});
		// The window's 41 tiles, plus an overscan margin to the left (clamped at 0).
		expect(tiles.sort((x, y) => x - y)).toEqual(Array.from({ length: 46 }, (_, i) => i));
		expect(stateAt(store.getState().stateSeries['SER-A']!, start + 39 * TILE_SECONDS * 1000, Infinity)).toBe('active');
	});

	test('a window reaching past now asks for, and draws, nothing after the live tile (#524)', async () => {
		const store = makeStore();
		const now = 2.5 * TILE_SECONDS * 1000;
		tickClockTo(now);
		await store.getState().loadTimelineWindow(DRIVES, { start: 0, end: 6 * TILE_SECONDS * 1000 });
		const runs = getStateTiles.mock.calls.map(c => c[0] as { to: number });
		expect(Math.max(...runs.map(r => r.to))).toBe(3 * TILE_SECONDS);
		const series = store.getState().stateSeries['SER-A']!;
		expect(seriesToSegments(series).at(-1)).toMatchObject({ state: 'active', endedAt: null });
		expect(stateAt(series, 4 * TILE_SECONDS * 1000, now)).toBeNull();
	});

	test('a pan across tiles already held asks for nothing', async () => {
		const store = makeStore();
		getStateTiles.mockImplementation(async q => ({ ...tilesFor(q), settled_to: 1e12 }));
		tickClockTo(4 * TILE_SECONDS * 1000 - 1);
		await store.getState().loadTimelineWindow(DRIVES, { start: 0, end: 4 * TILE_SECONDS * 1000 });
		const before = getStateTiles.mock.calls.length;
		await store.getState().loadTimelineWindow(DRIVES, { start: TILE_SECONDS * 1000, end: 3 * TILE_SECONDS * 1000 });
		expect(getStateTiles.mock.calls.length).toBe(before);
		expect(stateAt(store.getState().stateSeries['SER-A']!, 2 * TILE_SECONDS * 1000, Infinity)).toBe('active');
	});

	test('tiles landing mid-load commit once per frame, every drive together, newest first', async () => {
		const store = makeStore();
		const pending: (() => void)[] = [];
		getStateTiles.mockImplementation(
			q => new Promise<TimelineStatesResponse>(res => pending.push(() => res(tilesFor(q)))),
		);
		const end = 20 * TILE_SECONDS * 1000;
		tickClockTo(end - 1);
		const load = store.getState().loadTimelineWindow(DRIVES, { start: 0, end });
		let commits = 0;
		store.subscribe((next, prev) => {
			if (next.stateSeries !== prev.stateSeries) commits++;
		});
		expect(pending).toHaveLength(2);
		pending.splice(0).forEach(release => release());
		await vi.waitFor(() => expect(commits).toBe(1));
		for (const key of ['SER-A', 'SER-B', 'SER-C']) {
			const series = store.getState().stateSeries[key]!;
			expect(stateAt(series, end - 1000, end)).toBe('active');
			expect(stateAt(series, 1000, end) ?? 'unknown').toBe('unknown');
		}
		while (pending.length > 0) {
			pending.splice(0).forEach(release => release());
			await new Promise(r => setTimeout(r, 0));
		}
		await load;
		expect(stateAt(store.getState().stateSeries['SER-A']!, 1000, end)).toBe('active');
	});

	test('reads codes through the answer’s own state table', async () => {
		getStateTiles.mockImplementation(async q => tilesFor(q, 'idle'));
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(stateAt(store.getState().stateSeries['SER-A']!, 50_000, 100_000)).toBe('idle');
	});

	test('a state index outside the answer’s table reads unknown, never active', async () => {
		getStateTiles.mockImplementation(async q => {
			const r = tilesFor(q);
			for (const t of r.tiles) for (const d of Object.values(t.disks)) d.start = 99;
			return r;
		});
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(stateAt(store.getState().stateSeries['SER-A']!, 50_000, 100_000)).toBeNull();
	});

	test('a malformed answer paints nothing and still advances the clock', async () => {
		getStateTiles.mockResolvedValue([]);
		const store = makeStore();
		tickClockTo(7_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(Object.values(store.getState().stateSeries).every(s => s.n === 0)).toBe(true);
		expect(store.getState().dataAsOf).toBe(7_000);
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
							{ ...wake, id: 8, source: 'disk_read', process_name: 'jellyfin', identity_id: 3, detail: null },
							{
								...wake,
								id: 9,
								source: 'txg_writer',
								process_name: 'smbd',
								identity_id: 4,
								write_count: 2,
								detail: 'Verified writer in TXG 41',
							},
							{
								type: 'session',
								id: 10,
								pool: 'tank',
								process_name: 'smbd',
								identity_id: 4,
								started_at: 90,
								ended_at: 110,
								woke_disk: 1,
								read_count: 42,
								write_count: 17,
								wake_evidence: [
									{ source: 'disk_read', confidence: 'high', detail: 'Read missed the cache', miss_count: 2 },
									{ source: 'txg_candidate', confidence: 'low', detail: 'Wrote before TXG 42' },
								],
							},
						],
			),
		);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		const [span, txg, reader, writer, matched] = store.getState().activityByPool.tank!;
		expect(span).toMatchObject({ kind: 'maintenance', operation: 'scrub', startedAt: 10_000 });
		expect(txg).toMatchObject({
			kind: 'cause',
			source: 'txg',
			name: 'ZFS txg sync',
			detail: 'txg 9 · 4 KiB flushed',
			wokeDisk: true,
			startedAt: 100_000,
		});
		expect(reader).toMatchObject({
			process: 'jellyfin',
			identityId: 3,
			wokeDisk: true,
			fromWake: true,
			wakeSource: 'disk_read',
		});
		expect(reader).not.toHaveProperty('kind');
		expect(writer).toMatchObject({
			process: 'smbd',
			identityId: 4,
			wokeDisk: true,
			fromWake: true,
			wakeSource: 'txg_writer',
			wakeEvidence: [{ source: 'txg_writer', confidence: 'high', detail: 'Verified writer in TXG 41' }],
		});
		expect(writer).not.toHaveProperty('kind');
		expect(matched).toMatchObject({
			wokeDisk: true,
			readCount: 42,
			writeCount: 17,
			wakeEvidence: [
				{ source: 'disk_read', confidence: 'high', detail: 'Read missed the cache' },
				{ source: 'txg_candidate', confidence: 'low', detail: 'Wrote before TXG 42' },
			],
		});
		expect(sessionFromDatum(matched)).toMatchObject({
			count: 1,
			wokeDisk: true,
			readsCounted: true,
			readCount: 42,
			writeCount: 17,
			missCount: 2,
			wakeEvidence: [{ via: 'read' }, { via: 'write' }],
		});
		expect(matched).not.toHaveProperty('fromWake');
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

	test('a superseded load commits nothing; the newer one commits the tile both waited for', async () => {
		const store = makeStore();
		let release!: () => void;
		getStateTiles.mockImplementationOnce(
			q =>
				new Promise<TimelineStatesResponse>(res => {
					release = () => res(tilesFor(q, 'standby'));
				}),
		);
		tickClockTo(1_000);
		const first = store.getState().loadTimelineWindow([DRIVES[0]!], WINDOW);
		tickClockTo(2_000);
		const second = store.getState().loadTimelineWindow([DRIVES[0]!], WINDOW);
		// The tile is in flight for the first load, so the second does not ask again.
		expect(getStateTiles).toHaveBeenCalledTimes(1);
		tickClockTo(3_000);
		release();
		await Promise.all([first, second]);
		expect(stateAt(store.getState().stateSeries['SER-A']!, 0, 3_000)).toBe('standby');
		expect(store.getState().dataAsOf).toBe(3_000);
	});

	test('a failed load still advances the clock so the marker does not freeze', async () => {
		const store = makeStore();
		getStateTiles.mockRejectedValueOnce(new Error('unreachable'));

		tickClockTo(9_000);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);

		expect(store.getState().dataAsOf).toBe(9_000);
		expect(Object.values(store.getState().stateSeries).every(s => s.n === 0)).toBe(true);
	});

	test('asks for no activity on behalf of a pool-less drive', async () => {
		const store = makeStore();
		// io_sessions are recorded per pool and the sampler drops IO that resolves to
		// no pool, so there is nothing to ask for — and asking under a placeholder
		// name would filter `s.pool = 'Unknown'` and match nothing anyway.
		await store.getState().loadTimelineWindow([{ id: 9, key: 'SER-Z', pool: null, absentSince: null }], WINDOW);

		expect(getActivity).not.toHaveBeenCalled();
		expect(getStateTiles).toHaveBeenCalledTimes(1); // its power history still loads
		expect(store.getState().stateSeries['SER-Z']).toBeDefined();
		expect(store.getState().activityByPool).toEqual({});
	});

	test('no drives — no requests', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([], WINDOW);
		expect(getStateTiles).not.toHaveBeenCalled();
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
		await vi.waitFor(() => expect(store.getState().stateSeries['SER-A']).toBeDefined());
		expect(store.getState().platterIoByDrive).toEqual({});

		resolvePlatter({ bucket_seconds: 60, step_seconds: 60, recorded_to: null, disks: [] });
		await done;
		expect(store.getState().platterIoByDrive['SER-A']).toBeDefined();
	});

	test('a failed platter read still paints the power bars', async () => {
		getPlatterIo.mockRejectedValue(new Error('500'));
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().stateSeries['SER-A']).toBeDefined();
		expect(store.getState().platterIoByDrive).toEqual({});
	});

	test('a platter body of the wrong shape still paints the power bars', async () => {
		getPlatterIo.mockResolvedValue([]);
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().stateSeries['SER-A']).toBeDefined();
		expect(store.getState().platterIoByDrive).toEqual({});
	});
});

describe('recorded wakes', () => {
	const wake = (id: number, woken_at: number, disk_ids = [1]) => ({ id, woken_at, pool: 'tank', disk_ids });

	test('loads a view near now with its margin and no end, so a live wake counts', async () => {
		tickClockTo(100_000);
		getTimelineWakes.mockResolvedValue([wake(1, 60)]);
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, { start: 60_000, end: 100_000 });
		expect(getTimelineWakes).toHaveBeenCalledWith({ from: 40 }, expect.anything());
		expect(store.getState().wakes).toEqual({ range: { start: 40_000, end: Infinity }, events: [wake(1, 60)] });

		store.getState().applyLiveWake(wake(2, 110));
		expect(store.getState().wakes!.events).toHaveLength(2);
	});

	test('a past view holds only the range it asked for', async () => {
		tickClockTo(10_000_000);
		const store = makeStore();
		await store.getState().loadTimelineWindow(DRIVES, { start: 200_000, end: 300_000 });
		expect(getTimelineWakes).toHaveBeenCalledWith({ from: 150, to: 350 }, expect.anything());
		expect(store.getState().wakes!.range).toEqual({ start: 150_000, end: 350_000 });
	});

	test('a failed load is not an empty one, and keeps the wakes already held', async () => {
		const store = makeStore();
		getTimelineWakes.mockRejectedValueOnce(new Error('500'));
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState()).toMatchObject({ wakes: null, wakeRefreshFailed: true, timelineError: false });

		getTimelineWakes.mockResolvedValueOnce([wake(1, 60)]);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().wakeRefreshFailed).toBe(false);

		getTimelineWakes.mockRejectedValueOnce(new Error('500'));
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		expect(store.getState().wakes!.events).toEqual([wake(1, 60)]);
		expect(store.getState().wakeRefreshFailed).toBe(true);
	});

	test('a wake streamed while a load is in flight survives its answer, counted once', async () => {
		let answer!: (v: unknown) => void;
		getTimelineWakes.mockReturnValue(new Promise(r => (answer = r)));
		const store = makeStore();
		const done = store.getState().loadTimelineWindow(DRIVES, WINDOW);
		store.getState().applyLiveWake(wake(1, 60));
		store.getState().applyLiveWake(wake(2, 70, [1, 2]));
		answer([wake(1, 60)]);
		await done;
		expect(store.getState().wakes!.events).toEqual([wake(1, 60), wake(2, 70, [1, 2])]);
	});

	test('a superseded load cannot replace the newer one', async () => {
		let answer!: (v: unknown) => void;
		getTimelineWakes.mockReturnValueOnce(new Promise(r => (answer = r)));
		const store = makeStore();
		const first = store.getState().loadTimelineWindow(DRIVES, WINDOW);
		getTimelineWakes.mockResolvedValueOnce([wake(2, 70)]);
		await store.getState().loadTimelineWindow(DRIVES, WINDOW);
		answer([wake(1, 60)]);
		await first;
		expect(store.getState().wakes!.events).toEqual([wake(2, 70)]);
	});
});

describe('applyLiveState', () => {
	test('extends the drive bar and steps the clock in the same commit', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW);

		let commits = 0;
		store.subscribe(() => commits++);
		store.getState().applyLiveState('SER-A', 150_000, 'STANDBY_Z', 'sleep');

		expect(commits).toBe(1);
		expect(store.getState().dataAsOf).toBe(150_000);
		expect(seriesToSegments(store.getState().stateSeries['SER-A']!)).toEqual([
			{ startedAt: 0, endedAt: 150_000, state: 'active' },
			{ startedAt: 150_000, endedAt: null, state: 'standby' },
		]);
	});

	test('a live model-specific tier wins over the generic raw-state mapping', async () => {
		const store = makeStore();
		await store.getState().loadTimelineWindow([DRIVES[0]], WINDOW);
		store.getState().applyLiveState('SER-A', 150_000, 'IDLE_C', 'sleep');
		expect(seriesToSegments(store.getState().stateSeries['SER-A']!).at(-1)?.state).toBe('standby');
	});

	test('ignores a drive with no history loaded yet', () => {
		const store = makeStore();
		const before = store.getState().dataAsOf;
		store.getState().applyLiveState('SER-NOPE', 150_000, 'ACTIVE', 'spinning');
		expect(store.getState().stateSeries).toEqual({});
		expect(store.getState().dataAsOf).toBe(before);
	});
});

describe('a range of its own (#467)', () => {
	const DAY = 86_400_000;
	// Drive A sleeps for its whole last day and was awake a week before.
	function history(q: { disks: number[]; from: number; to: number; tile: number }) {
		const r = tilesFor(q);
		for (const t of r.tiles) {
			const held = t.from * 1000 >= 9 * DAY ? 'standby' : 'active';
			for (const d of Object.values(t.disks)) d.start = STATES.indexOf(held);
		}
		return { ...r, settled_to: 1e12 };
	}

	test('reads the last 24h while the loader holds a window a week back', async () => {
		getStateTiles.mockImplementation(async q => history(q));
		tickClockTo(10 * DAY - 1);
		const store = makeStore();
		await store.getState().loadTimelineWindow([DRIVES[0]!], { start: 2 * DAY, end: 3 * DAY });
		expect(stateAt(store.getState().stateSeries['SER-A']!, 2.5 * DAY, 10 * DAY)).toBe('active');

		const before = store.getState().tileVersion;
		store.getState().watchSeries('stat', [DRIVES[0]!], { start: 9 * DAY, end: 10 * DAY });
		await vi.waitFor(() => expect(store.getState().tileVersion).toBeGreaterThan(before));
		const [last24h] = store.getState().readSeries([DRIVES[0]!], { start: 9 * DAY, end: 10 * DAY });
		expect(stateAt(last24h!, 9.5 * DAY, 10 * DAY)).toBe('standby');
		// The loader's own window is untouched.
		expect(stateAt(store.getState().stateSeries['SER-A']!, 2.5 * DAY, 10 * DAY)).toBe('active');
	});
});

describe('fetching the view, not everything to now (#473)', () => {
	const DAY = 86_400_000;

	test('a view a month back asks for its own range and the live tile, nothing between', async () => {
		getStateTiles.mockImplementation(async q => ({ ...tilesFor(q), settled_to: 29 * 86_400 }));
		tickClockTo(30 * DAY);
		const store = makeStore();
		const view = { start: 2 * DAY, end: 3 * DAY };
		await store.getState().loadTimelineWindow(DRIVES, view);

		expect(getActivity).toHaveBeenCalledWith(
			expect.objectContaining({ from: (2 * DAY) / 1000, to: (3 * DAY) / 1000 }),
			expect.anything(),
		);
		const tiles = getStateTiles.mock.calls.flatMap(c => {
			const q = c[0] as { from: number; to: number; tile: number };
			return Array.from({ length: (q.to - q.from) / q.tile }, (_, i) => (q.from + i * q.tile) * 1000);
		});
		expect(tiles.filter(t => t >= 4 * DAY && t < 29 * DAY)).toEqual([]);
		expect(Math.min(...tiles)).toBe(1.5 * DAY);
		// `now` sits on a tile boundary: the live tile is the one it opens.
		expect(Math.max(...tiles)).toBe(30 * DAY);
		// The status readouts read now, whatever the view.
		expect(stateAt(store.getState().stateSeries['SER-A']!, 30 * DAY, 30 * DAY)).toBe('active');
		expect(stateAt(store.getState().stateSeries['SER-A']!, 30 * DAY - 1000, 30 * DAY)).toBe('active');
		// The view itself is drawn from its own tiles.
		expect(stateAt(store.getState().stateSeries['SER-A']!, 2.5 * DAY, 30 * DAY)).toBe('active');
	});
});
