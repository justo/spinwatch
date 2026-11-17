import { describe, test, expect } from 'bun:test';
import { defaultPowerTier, type Tier } from '@spinwatch/shared';
import { openMemoryDb, registerDisk, insertState } from '../db';
import { setPoolMonitored } from '../db/queries/poolMonitoring';
import { queryStateTiles, STATE_CODES, TILE_ROW_CAP } from './states';

const TILE = 3600;
const T0 = 1_700_000_000 - (1_700_000_000 % TILE);
const code = (key: string) => STATE_CODES.indexOf(key);

function setup() {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank' });
	const id = (db.prepare("SELECT disk_id FROM pool_memberships WHERE device = '/dev/sda'").get() as { disk_id: number })
		.disk_id;
	const at = (raw: string, ts: number, tier: Tier = defaultPowerTier(raw) ?? 'unreadable') =>
		insertState(db, '/dev/sda', raw, tier, ts);
	const tiles = (count = 3, from = T0) =>
		queryStateTiles(db, { diskIds: [id], from, to: from + count * TILE, tile: TILE });
	const disk = (t: ReturnType<typeof tiles>[number]) => t.disks[id]!;
	return { db, id, at, tiles, disk };
}

describe('queryStateTiles', () => {
	test('a tile inside a long sleep has no rows and starts from a row long before', () => {
		const { at, tiles, disk } = setup();
		at('STANDBY', T0 - 30 * 86_400);
		const [a, b] = tiles(2);
		expect(disk(a!)).toEqual({ start: code('standby'), t: [], s: [], truncated: false });
		expect(disk(b!).start).toBe(code('standby'));
	});

	test('a drive with no earlier row starts null', () => {
		const { at, tiles, disk } = setup();
		at('ACTIVE', T0 + 10);
		const [a, b] = tiles(2);
		expect(disk(a!)).toEqual({ start: null, t: [10], s: [code('active')], truncated: false });
		expect(disk(b!).start).toBe(code('active'));
	});

	test("each tile's start is the previous tile's last state", () => {
		const { at, tiles, disk } = setup();
		at('ACTIVE', T0 - 5);
		at('STANDBY', T0 + 100);
		at('ACTIVE', T0 + TILE + 50);
		at('STANDBY', T0 + TILE + 60);
		const out = tiles(3);
		for (let i = 1; i < out.length; i++) {
			const prev = disk(out[i - 1]!);
			expect(disk(out[i]!).start).toBe(prev.s.at(-1) ?? prev.start);
		}
		expect(disk(out[1]!).t).toEqual([50, 60]);
	});

	test('raw modes that draw alike collapse, including against start', () => {
		const { at, tiles, disk } = setup();
		at('IDLE_A', T0 - 1);
		for (let i = 0; i < 50; i++) at(i % 2 ? 'IDLE_A' : 'IDLE_B', T0 + i * 30);
		at('STANDBY_Y', T0 + 2000);
		at('STANDBY_Z', T0 + 2030);
		expect(disk(tiles(1)[0]!)).toEqual({ start: code('idle'), t: [2000], s: [code('standby')], truncated: false });
	});

	test('rows in the same second keep insertion order', () => {
		const { at, tiles, disk } = setup();
		at('ACTIVE', T0 + 5);
		at('STANDBY', T0 + 5);
		expect(disk(tiles(1)[0]!).s).toEqual([code('active'), code('standby')]);
	});

	test('an unmapped raw state is unreadable, not dropped', () => {
		const { at, tiles, disk } = setup();
		at('ACTIVE', T0 + 1);
		at('UNRECOGNISED', T0 + 2);
		at('ACTIVE', T0 + 3);
		at('constructor', T0 + 4);
		expect(disk(tiles(1)[0]!).s).toEqual([code('active'), code('unreadable'), code('active'), code('unreadable')]);
	});

	test('a capped tile keeps its oldest rows and the next tile still starts true', () => {
		const { at, tiles, disk } = setup();
		const big = TILE_ROW_CAP + 10;
		for (let i = 0; i < big; i++) at(i % 2 ? 'ACTIVE' : 'STANDBY', T0 + Math.floor((i * (TILE - 1)) / big));
		const [a, b] = tiles(2);
		expect(disk(a!).truncated).toBe(true);
		expect(disk(a!).t).toHaveLength(TILE_ROW_CAP);
		expect(disk(a!).t[0]).toBe(0);
		expect(disk(b!).start).toBe((big - 1) % 2 ? code('active') : code('standby'));
		expect(disk(b!).truncated).toBe(false);
	});

	test('coverage is clipped to each tile, an open session to its last heartbeat', () => {
		const { db, tiles } = setup();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			T0 - 50,
			T0 + 200,
			T0 + 200,
		);
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, NULL)').run(
			T0 + 1000,
			T0 + TILE + 30,
		);
		const [a, b, c] = tiles(3);
		expect(a!.coverage).toEqual([
			[0, 200],
			[1000, TILE],
		]);
		expect(b!.coverage).toEqual([[0, 30]]);
		expect(c!.coverage).toEqual([]);
	});

	test('rows outside the run never leak in', () => {
		const { at, tiles, disk } = setup();
		at('ACTIVE', T0 + 2 * TILE);
		const [a] = tiles(2);
		expect(disk(a!)).toEqual({ start: null, t: [], s: [], truncated: false });
	});

	test('an open session with a fresh heartbeat covers through the tile; a stale one stops at it', () => {
		const { db, id } = setup();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, NULL)').run(
			T0 + 100,
			T0 + 500,
		);
		const q = { diskIds: [id], from: T0, to: T0 + TILE, tile: TILE };
		expect(queryStateTiles(db, q, { now: T0 + 520, graceSeconds: 60 })[0]!.coverage).toEqual([[100, TILE]]);
		expect(queryStateTiles(db, q, { now: T0 + 600, graceSeconds: 60 })[0]!.coverage).toEqual([[100, 500]]);
		expect(queryStateTiles(db, q)[0]!.coverage).toEqual([[100, 500]]);
	});

	test('a tile that starts after now is empty: no carried state, no coverage (#524)', () => {
		const { db, id, at } = setup();
		at('ACTIVE', T0 + 10);
		db.run('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, NULL)', [T0, T0 + 500]);
		const q = { diskIds: [id], from: T0, to: T0 + 3 * TILE, tile: TILE };
		const [live, next, later] = queryStateTiles(db, q, { now: T0 + 520, graceSeconds: 60 });
		expect(live!.coverage).toEqual([[0, TILE]]);
		for (const tile of [next!, later!]) {
			expect(tile.coverage).toEqual([]);
			expect(tile.disks[id]).toEqual({ start: null, t: [], s: [], truncated: false });
		}
	});

	test('a closed session never extends, however recent', () => {
		const { db, id } = setup();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			T0 + 100,
			T0 + 500,
			T0 + 500,
		);
		const q = { diskIds: [id], from: T0, to: T0 + TILE, tile: TILE };
		expect(queryStateTiles(db, q, { now: T0 + 501, graceSeconds: 60 })[0]!.coverage).toEqual([[100, 500]]);
	});
});

test('carry-in and changes respect model-specific tiers rather than generic raw-state assumptions', () => {
	const { at, tiles, disk } = setup();
	at('IDLE_C', T0 - 1, 'spinning');
	at('STANDBY_Y', T0 + 10, 'low_power');
	at('IDLE_C', T0 + 20, 'sleep');
	at('UNKNOWN 0x7f', T0 + 30, 'unreadable');
	expect(disk(tiles(1)[0]!)).toEqual({
		start: code('idle'),
		t: [10, 20, 30],
		s: [code('idle_c'), code('standby'), code('unreadable')],
		truncated: false,
	});
});

test('switching monitoring off and on leaves NO DATA until the next observed state', () => {
	const { db, at, tiles, disk } = setup();
	at('ACTIVE', T0 - 1);
	setPoolMonitored(db, 'tank', false, T0 + 10);
	setPoolMonitored(db, 'tank', true, T0 + TILE + 10);
	at('STANDBY', T0 + TILE + 20);
	at('UNREADABLE', T0 + TILE + 30, 'unreadable');
	const [first, second] = tiles(2);
	expect(disk(first!)).toEqual({ start: code('active'), t: [10], s: [code('unknown')], truncated: false });
	expect(disk(second!)).toEqual({
		start: code('unknown'),
		t: [20, 30],
		s: [code('standby'), code('unreadable')],
		truncated: false,
	});
});
