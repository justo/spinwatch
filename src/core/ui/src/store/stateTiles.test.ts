import { describe, test, expect, vi } from 'vitest';
import type { TimelineStatesResponse } from '@spinwatch/shared';
import { TileCache, type TileQuery } from './stateTiles';
import { stateAt } from '../components/timeline/lib/stateSeries';

const TILE = 3600;
const H = TILE * 1000;
const STATES = ['active', 'idle', 'standby', 'unknown'];

// A fake #462: per-disk rows in seconds, tiled the way the server tiles them.
function fakeServer() {
	const rows = new Map<number, [number, string][]>();
	const server = {
		rows,
		epoch: 'boot:0',
		settledTo: 1e12,
		calls: [] as TileQuery[],
		hold: false,
		pending: [] as { resolve: () => void; reject: (e: Error) => void }[],
		answer(q: TileQuery): TimelineStatesResponse {
			const tiles = [];
			for (let from = q.from; from < q.to; from += q.tile) {
				const disks: TimelineStatesResponse['tiles'][number]['disks'] = {};
				for (const disk of q.disks) {
					const all = rows.get(disk) ?? [];
					const before = all.filter(r => r[0] < from).at(-1);
					const inside = all.filter(r => r[0] >= from && r[0] < from + q.tile);
					disks[String(disk)] = {
						start: before ? STATES.indexOf(before[1]) : null,
						t: inside.map(r => r[0] - from),
						s: inside.map(r => STATES.indexOf(r[1])),
						truncated: false,
					};
				}
				tiles.push({ from, coverage: [[0, q.tile]] as [number, number][], disks });
			}
			return { epoch: server.epoch, now: 0, settled_to: server.settledTo, tile: q.tile, states: STATES, tiles };
		},
		fetch(q: TileQuery): Promise<TimelineStatesResponse> {
			server.calls.push(q);
			if (!server.hold) return Promise.resolve(server.answer(q));
			return new Promise((resolve, reject) =>
				server.pending.push({ resolve: () => resolve(server.answer(q)), reject }),
			);
		},
	};
	return server;
}

function setup(over: Partial<ConstructorParameters<typeof TileCache>[0]> = {}) {
	const server = fakeServer();
	let clock = 1_000_000;
	const changes: { live: boolean }[] = [];
	const warn = vi.fn();
	const cache = new TileCache({
		tileSeconds: TILE,
		fetchTiles: q => server.fetch(q),
		onChange: e => changes.push(e),
		now: () => clock,
		warn,
		...over,
	});
	return { server, cache, changes, warn, tick: (ms: number) => (clock += ms) };
}

const flush = () => new Promise(r => setTimeout(r, 0));

describe('planning', () => {
	test('one request per run of tiles, every disk in it', async () => {
		const { server, cache } = setup();
		cache.register('a', [1, 2], { start: 0, end: 3 * H });
		await cache.pump();
		expect(server.calls).toEqual([{ disks: [1, 2], from: 0, to: 3 * TILE, tile: TILE }]);
	});

	test('runs stop at 8 tiles, and visible tiles nearest now go first', async () => {
		const { server, cache } = setup({ maxInFlight: 1 });
		cache.register('a', [1], { start: 0, end: 20 * H }, { start: 15 * H, end: 17 * H });
		await cache.pump();
		expect(server.calls.map(c => [c.from / TILE, c.to / TILE])).toEqual([
			[15, 17],
			[17, 20],
			[8, 15],
			[0, 8],
		]);
	});

	test('different disk sets make different requests', async () => {
		const { server, cache } = setup();
		cache.register('a', [1], { start: 0, end: H });
		cache.register('b', [2], { start: H, end: 2 * H });
		await cache.pump();
		expect(server.calls.map(c => c.disks).sort()).toEqual([[1], [2]]);
	});

	test('at most two requests in flight, and need that went away is not sent', async () => {
		const { server, cache } = setup({ runTiles: 1 });
		server.hold = true;
		cache.register('a', [1], { start: 0, end: 4 * H });
		const done = cache.pump();
		expect(server.calls).toHaveLength(2);
		cache.register('a', [1], { start: 3 * H, end: 4 * H });
		server.pending.forEach(p => p.resolve());
		server.hold = false;
		await done;
		expect(server.calls.map(c => c.from / TILE)).toEqual([3, 2]);
	});

	test('a tile in flight is never requested twice', async () => {
		const { server, cache } = setup();
		server.hold = true;
		cache.register('a', [1], { start: 0, end: H });
		const first = cache.pump();
		cache.register('b', [1], { start: 0, end: H });
		const second = cache.pump();
		expect(server.calls).toHaveLength(1);
		server.pending[0]!.resolve();
		await Promise.all([first, second]);
	});

	test('a pan across held tiles sends nothing', async () => {
		const { server, cache } = setup();
		cache.register('a', [1], { start: 0, end: 10 * H });
		await cache.pump();
		const before = server.calls.length;
		cache.register('a', [1], { start: 2 * H, end: 6 * H });
		await cache.pump();
		expect(server.calls).toHaveLength(before);
	});
});

describe('settled and live tiles', () => {
	test('a settled tile is never fetched again; a live one is once it goes stale', async () => {
		const { server, cache, tick } = setup();
		server.settledTo = 2 * TILE;
		cache.register('a', [1], { start: 0, end: 3 * H });
		await cache.pump();
		await cache.pump();
		expect(server.calls).toHaveLength(1);
		tick(15_000);
		await cache.pump();
		expect(server.calls.at(-1)).toMatchObject({ from: 2 * TILE, to: 3 * TILE });
		expect(server.calls).toHaveLength(2);
	});

	test('a tile fetched while live is fetched again once settled, even if a later answer settled it', async () => {
		const { server, cache, tick } = setup();
		server.settledTo = 0;
		server.rows.set(1, [[10, 'active']]);
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		// A row lands late inside the first tile, then time moves on and it settles.
		server.rows.set(1, [
			[10, 'active'],
			[3000, 'standby'],
		]);
		server.settledTo = 3 * TILE;
		cache.register('a', [1], { start: 0, end: 2 * H });
		tick(15_000);
		await cache.pump();
		expect(stateAt(cache.series(1, { start: 0, end: 2 * H }), 3_100_000, 2 * H)).toBe('standby');
		const calls = server.calls.length;
		tick(60_000);
		await cache.pump();
		expect(server.calls).toHaveLength(calls);
	});

	test('reports when a landed answer held a live tile', async () => {
		const { server, cache, changes } = setup();
		server.settledTo = TILE;
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		cache.register('a', [1], { start: H, end: 2 * H });
		await cache.pump();
		expect(changes).toEqual([{ live: false }, { live: true }]);
	});

	test('a live tile holds its last state to now; a settled one closes at its end', async () => {
		const { server, cache } = setup();
		server.rows.set(1, [[10, 'standby']]);
		server.settledTo = 0;
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		const live = cache.series(1, { start: 0, end: H });
		expect(stateAt(live, H / 2, H / 2)).toBe('standby');
		expect(live.t[live.n - 1]).toBe(H);
		expect(live.s[live.n - 1]).not.toBe(live.s[0]);
	});
});

describe('assembly', () => {
	test('the flip: every tile reads its own start, however busy the range', async () => {
		const { server, cache } = setup();
		const rows: [number, string][] = [];
		for (let i = 0; i < 2000; i++) rows.push([i * 30, i % 2 ? 'standby' : 'idle']);
		server.rows.set(1, rows);
		cache.register('a', [1], { start: 0, end: 17 * H });
		await cache.pump();
		const series = cache.series(1, { start: 0, end: 17 * H });
		for (const [at, state] of rows) expect(stateAt(series, at * 1000 + 15_000, 17 * H)).toBe(state);
	});

	test('a tile not held reads unknown, not its neighbour', async () => {
		const { server, cache } = setup();
		server.rows.set(1, [[0, 'active']]);
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		expect(stateAt(cache.series(1, { start: 0, end: 2 * H }), H + 10, 3 * H)).toBe('unknown');
	});

	test('a live change folds into the live tile and supersedes what follows', async () => {
		const { server, cache } = setup();
		server.rows.set(1, [
			[10, 'active'],
			[100, 'standby'],
		]);
		server.settledTo = 0;
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		expect(cache.applyLive(1, 50_000, 'idle')).toBe(true);
		const series = cache.series(1, { start: 0, end: H });
		expect(stateAt(series, 60_000, H)).toBe('idle');
		expect(stateAt(series, 200_000, H)).toBe('idle');
		expect(cache.applyLive(9, 50_000, 'idle')).toBe(false);
	});

	test('a live change never rewrites a settled tile', async () => {
		const { server, cache } = setup();
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		expect(server.settledTo).toBeGreaterThan(TILE);
		expect(cache.applyLive(1, 50_000, 'idle')).toBe(false);
	});
});

describe('epoch', () => {
	test('a new epoch discards everything held; a retired one is ignored', async () => {
		const { server, cache } = setup();
		server.rows.set(1, [[10, 'active']]);
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		cache.register('a', [1], { start: H, end: 2 * H });
		server.rows.set(1, [[10, 'standby']]);
		server.epoch = 'boot:1';
		await cache.pump();
		cache.register('a', [1], { start: 0, end: 2 * H });
		await cache.pump();
		expect(stateAt(cache.series(1, { start: 0, end: 2 * H }), 20_000, 2 * H)).toBe('standby');

		server.epoch = 'boot:0';
		cache.register('a', [1], { start: 2 * H, end: 3 * H });
		await cache.pump();
		expect(cache.series(1, { start: 2 * H, end: 3 * H }).n).toBe(0);
	});
});

describe('cross-check', () => {
	test('a mismatch drops both tiles once, then accepts and warns', async () => {
		const { server, cache, warn } = setup();
		server.rows.set(1, [[10, 'active']]);
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		// Retention deleted the carry-in row the next tile would have started from.
		server.rows.set(1, []);
		cache.register('a', [1], { start: 0, end: 2 * H });
		await cache.pump();
		expect(server.calls.length).toBeGreaterThanOrEqual(3);
		expect(stateAt(cache.series(1, { start: 0, end: 2 * H }), 20_000, 2 * H)).toBeNull();

		expect(warn).not.toHaveBeenCalled();
	});

	test('a pair that still disagrees after a refetch is drawn as served, with one warning', async () => {
		const { server, cache, warn } = setup();
		const answer = server.answer.bind(server);
		server.answer = q => {
			const r = answer(q);
			for (const t of r.tiles) if (t.from === TILE) t.disks['1']!.start = STATES.indexOf('idle');
			return r;
		};
		server.rows.set(1, [[10, 'active']]);
		cache.register('a', [1], { start: 0, end: 2 * H });
		await cache.pump();
		await cache.pump();
		await cache.pump();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(stateAt(cache.series(1, { start: 0, end: 2 * H }), H + 10, 2 * H)).toBe('idle');
	});

	test('a truncated or live left tile is not checked', async () => {
		const { server, cache, warn } = setup();
		const answer = server.answer.bind(server);
		server.answer = q => {
			const r = answer(q);
			for (const t of r.tiles) {
				if (t.from === 0) t.disks['1']!.truncated = true;
				if (t.from === TILE) t.disks['1']!.start = STATES.indexOf('idle');
			}
			return r;
		};
		server.rows.set(1, [[10, 'active']]);
		cache.register('a', [1], { start: 0, end: 2 * H });
		await cache.pump();
		expect(server.calls).toHaveLength(1);
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('failures', () => {
	test('a failed request backs off instead of retrying at once', async () => {
		const { server, cache, tick } = setup();
		server.fetch = vi.fn(() => Promise.reject(new Error('down')));
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		await cache.pump();
		expect(server.fetch).toHaveBeenCalledTimes(1);
		tick(10_000);
		await cache.pump();
		expect(server.fetch).toHaveBeenCalledTimes(2);
	});

	test('a tile the answer left out is backed off, never a hot loop', async () => {
		const { server, cache } = setup();
		const answer = server.answer.bind(server);
		server.answer = q => ({ ...answer(q), tiles: [] });
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		await flush();
		expect(server.calls).toHaveLength(1);
	});

	test('a malformed answer is a failure', async () => {
		const { server, cache } = setup();
		server.fetch = vi.fn(() => Promise.resolve([] as unknown as TimelineStatesResponse));
		cache.register('a', [1], { start: 0, end: H });
		await cache.pump();
		await cache.pump();
		expect(server.fetch).toHaveBeenCalledTimes(1);
		expect(cache.series(1, { start: 0, end: H }).n).toBe(0);
	});
});

describe('eviction', () => {
	test('least recently used goes first, never a registered tile', async () => {
		const { server, cache, tick } = setup({ budget: 30 });
		const rows: [number, string][] = [];
		for (let i = 0; i < 100; i++) rows.push([i * 360, i % 2 ? 'standby' : 'active']);
		server.rows.set(1, rows);
		cache.register('a', [1], { start: 0, end: 3 * H });
		await cache.pump();
		tick(1);
		cache.register('a', [1], { start: 6 * H, end: 9 * H });
		await cache.pump();
		expect(cache.changesHeld).toBeLessThanOrEqual(30);
		const pinned = cache.series(1, { start: 6 * H, end: 9 * H });
		expect(stateAt(pinned, 6 * H + 1000, 9 * H)).toBe('active');
		cache.register('a', [1], { start: 0, end: 3 * H });
		const before = server.calls.length;
		await cache.pump();
		expect(server.calls.length).toBeGreaterThan(before);
	});
});
