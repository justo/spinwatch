import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../db';
import { PLATTER_BUCKET_SECONDS as B } from '../../db/queries/platterIo';
import type { DiskStatsWindow, ProbeClient } from '../probe-client';
import { createPlatterRecorder, PLATTER_BACKFILL_BUCKETS } from './platter-io';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

// A minute boundary, so bucket arithmetic below reads plainly.
const T0 = 1_789_700_400;
const iso = (unix: number) => new Date(unix * 1000).toISOString();

type Answer = (from: number, to: number) => DiskStatsWindow[] | Error;

function probe(answer: Answer) {
	const calls: { from: number; to: number }[] = [];
	const client = {
		diskStats: async (at: number, window: number) => {
			calls.push({ from: at - window, to: at + window });
			const out = answer(at - window, at + window);
			if (out instanceof Error) throw out;
			return out;
		},
	} as unknown as ProbeClient;
	return { client, calls };
}

function win(device: string, from: number, to: number, delta: Partial<DiskStatsWindow['delta']> = {}): DiskStatsWindow {
	return {
		device,
		from: iso(from),
		to: iso(to),
		delta: {
			reads_completed: 0,
			sectors_read: 0,
			writes_completed: 0,
			sectors_written: 0,
			io_ticks: 0,
			reset: false,
			...delta,
		},
	};
}

function setup(answer: Answer) {
	const db = openMemoryDb();
	const diskId = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
	const p = probe(answer);
	const record = createPlatterRecorder({ db, probe: p.client, signal: new AbortController().signal, log: silent });
	const rows = () => db.prepare('SELECT * FROM platter_io ORDER BY bucket_start').all() as Record<string, number>[];
	return {
		db,
		diskId,
		record,
		calls: p.calls,
		rows,
		devices: new Map([['sda', { diskId, joinedAt: T0 - PLATTER_BACKFILL_BUCKETS * B }]]),
	};
}

describe('platter I/O recorder', () => {
	test('asks the probe for each completed minute, bracketed on the bucket', async () => {
		const s = setup((from, to) => [win('sda', from - 3, to - 3, { writes_completed: 4, sectors_written: 64 })]);
		s.db
			.prepare('INSERT INTO platter_io (bucket_start, disk_id, sampled_from, sampled_to) VALUES (?, ?, ?, ?)')
			.run(T0 - 2 * B, s.diskId, 0, 0);

		// 20s past T0+B: the minutes starting T0-B and T0 have closed and settled.
		await s.record(s.devices, T0 + B + 20);

		expect(s.calls).toEqual([
			{ from: T0 - B, to: T0 },
			{ from: T0, to: T0 + B },
		]);
		const last = s.rows().at(-1)!;
		expect(last).toMatchObject({ bucket_start: T0, writes: 4, sectors_written: 64, reset: 0 });
		expect(last.sampled_from).toBe(T0 - 3);
	});

	test('requires both the minute and its bracketing samples to belong to this membership', async () => {
		const s = setup((from, to) => [win('sda', from - 2, to - 2)]);
		s.devices.set('sda', { diskId: s.diskId, joinedAt: T0 });
		await s.record(s.devices, T0 + 2 * B + 20);
		expect(s.rows().map(r => r.bucket_start)).toEqual([T0 + B]);
	});

	test('a minute that completed nothing is stored as a measured zero', async () => {
		const s = setup((from, to) => [win('sda', from, to)]);
		await s.record(s.devices, T0 + 20);
		const rows = s.rows();
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every(r => r.reset === 0 && r.reads === 0 && r.writes === 0)).toBe(true);
	});

	test('a device the probe omits gets no row, which is "not sampled"', async () => {
		const s = setup(() => []);
		await s.record(s.devices, T0 + 20);
		expect(s.rows()).toEqual([]);
		// …and the minutes are not asked for again.
		const asked = s.calls.length;
		await s.record(s.devices, T0 + 25);
		expect(s.calls.length).toBe(asked);
	});

	test('a reset is kept as unmeasured, never as a zero or as counts', async () => {
		const s = setup((from, to) => [win('sda', from, to, { reads_completed: 9, reset: true })]);
		await s.record(s.devices, T0 + 20);
		const row = s.rows().at(-1)!;
		expect(row.reset).toBe(1);
		expect(row.reads).toBe(0);
	});

	test('records only devices this tick maps to a drive', async () => {
		const s = setup((from, to) => [win('sda', from, to), win('sdz', from, to, { reads_completed: 1 })]);
		await s.record(s.devices, T0 + 20);
		expect(new Set(s.rows().map(r => r.disk_id))).toEqual(new Set([s.diskId]));
	});

	test('a tick with no mapped drives asks nothing and keeps its place', async () => {
		const s = setup((from, to) => [win('sda', from, to)]);
		expect(await s.record(new Map(), T0 + 20)).toBe(0);
		expect(s.calls).toEqual([]);
		await s.record(s.devices, T0 + 20);
		expect(s.rows()).toHaveLength(PLATTER_BACKFILL_BUCKETS);
	});

	test('backfills no further than the probe remembers', async () => {
		const s = setup((from, to) => [win('sda', from, to)]);
		await s.record(s.devices, T0 + 20);
		expect(s.calls).toHaveLength(PLATTER_BACKFILL_BUCKETS);
		expect(s.calls.at(-1)).toEqual({ from: T0 - B, to: T0 });
	});

	test('a restore during a query drops the bucket and keeps its place', async () => {
		let sameDb = true;
		const s = setup((from, to) => {
			if (from === T0) sameDb = false;
			return [win('sda', from, to)];
		});
		await s.record(s.devices, T0 + 20, () => sameDb);
		expect(s.rows()).toHaveLength(PLATTER_BACKFILL_BUCKETS);
		await s.record(s.devices, T0 + B + 20, () => sameDb);
		expect(s.rows()).toHaveLength(PLATTER_BACKFILL_BUCKETS);
		expect(s.calls.at(-1)).toEqual({ from: T0, to: T0 + B });
		await s.record(s.devices, T0 + B + 20, () => true);
		expect(s.rows().at(-1)).toMatchObject({ bucket_start: T0 });
	});

	test('a failed query is retried next tick rather than skipped', async () => {
		let fail = true;
		const s = setup((from, to) => (fail ? new Error('socket closed') : [win('sda', from, to)]));
		await s.record(s.devices, T0 + 20);
		expect(s.rows()).toEqual([]);
		fail = false;
		await s.record(s.devices, T0 + 25);
		expect(s.rows()).toHaveLength(PLATTER_BACKFILL_BUCKETS);
	});

	test('resumes after the newest stored bucket on restart', async () => {
		const s = setup((from, to) => [win('sda', from, to)]);
		s.db
			.prepare('INSERT INTO platter_io (bucket_start, disk_id, sampled_from, sampled_to) VALUES (?, ?, ?, ?)')
			.run(T0 - 3 * B, s.diskId, 0, 0);
		await s.record(s.devices, T0 + 20);
		expect(s.calls.map(c => c.from)).toEqual([T0 - 2 * B, T0 - B]);
	});
});
