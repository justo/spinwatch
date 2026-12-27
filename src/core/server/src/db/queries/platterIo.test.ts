import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '..';
import {
	PLATTER_BUCKET_SECONDS as B,
	clampPlatterRetentionDays,
	insertPlatterIo,
	platterStepSeconds,
	prunePlatterIo,
	queryPlatterIo,
	type PlatterIoBucket,
} from './platterIo';

const T0 = 1_789_700_400;

function bucket(disk_id: number, bucket_start: number, partial: Partial<PlatterIoBucket> = {}): PlatterIoBucket {
	return {
		bucket_start,
		disk_id,
		reset: false,
		reads: 0,
		writes: 0,
		sectors_read: 0,
		sectors_written: 0,
		io_ticks: 0,
		sampled_from: bucket_start,
		sampled_to: bucket_start + B,
		...partial,
	};
}

function setup() {
	const db = openMemoryDb();
	const a = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
	const b = registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'SERIAL456' });
	return { db, a, b };
}

describe('platter_io storage', () => {
	test('a stored bucket is never overwritten by a later answer', () => {
		const { db, a } = setup();
		expect(insertPlatterIo(db, [bucket(a, T0, { reads: 3 })])).toBe(1);
		expect(insertPlatterIo(db, [bucket(a, T0, { reads: 99 })])).toBe(0);
		const row = db.prepare('SELECT reads FROM platter_io').get() as { reads: number };
		expect(row.reads).toBe(3);
	});

	test('prunes buckets older than the retention period', () => {
		const { db, a } = setup();
		const now = T0 + 31 * 86_400;
		insertPlatterIo(db, [bucket(a, T0), bucket(a, now - 86_400)]);
		expect(prunePlatterIo(db, 30, now)).toBe(1);
		const rows = db.prepare('SELECT bucket_start FROM platter_io').all() as { bucket_start: number }[];
		expect(rows.map(r => r.bucket_start)).toEqual([now - 86_400]);
	});

	test('a retention of 0 is the default, never forever', () => {
		const { db, a } = setup();
		insertPlatterIo(db, [bucket(a, T0), bucket(a, T0 + 10 * 86_400)]);
		expect(clampPlatterRetentionDays(0)).toBe(30);
		expect(clampPlatterRetentionDays(9999)).toBe(365);
		expect(prunePlatterIo(db, 0, T0 + 31 * 86_400)).toBe(1);
	});
});

describe('queryPlatterIo', () => {
	test('serves minutes as recorded for a short window', () => {
		const { db, a } = setup();
		insertPlatterIo(db, [bucket(a, T0, { reads: 2, sectors_read: 16 }), bucket(a, T0 + B)]);
		const res = queryPlatterIo(db, { from: T0, to: T0 + 3600 });
		expect(res.step_seconds).toBe(60);
		expect(res.disks).toEqual([
			{
				disk_id: a,
				steps: [
					{ at: T0, reads: 2, writes: 0, sectors_read: 16, sectors_written: 0, measured: 1, reset: 0 },
					{ at: T0 + B, reads: 0, writes: 0, sectors_read: 0, sectors_written: 0, measured: 1, reset: 0 },
				],
			},
		]);
	});

	test('sums a wide window into coarser steps, keeping resets out of measured', () => {
		const { db, a, b } = setup();
		const step = platterStepSeconds(86_400);
		expect(step).toBe(240);
		insertPlatterIo(db, [
			bucket(a, T0, { writes: 1 }),
			bucket(a, T0 + B, { writes: 2 }),
			bucket(a, T0 + 2 * B, { reset: true, writes: 50 }),
			bucket(b, T0 + 3 * B),
		]);
		const res = queryPlatterIo(db, { from: T0, to: T0 + 86_400 });
		expect(res.step_seconds).toBe(240);
		const stepStart = Math.floor(T0 / step) * step;
		const byDisk = Object.fromEntries(res.disks.map(d => [d.disk_id, d.steps]));
		// T0 is not a 240s boundary, so the four minutes may straddle two steps.
		const totals = (id: number) =>
			byDisk[id]!.reduce(
				(acc, s) => ({
					writes: acc.writes + s.writes,
					measured: acc.measured + s.measured,
					reset: acc.reset + s.reset,
				}),
				{ writes: 0, measured: 0, reset: 0 },
			);
		expect(totals(a)).toEqual({ writes: 3, measured: 2, reset: 1 });
		expect(totals(b)).toEqual({ writes: 0, measured: 1, reset: 0 });
		expect(byDisk[a]!.every(s => s.at % step === 0 && s.at >= stepStart)).toBe(true);
	});

	test('the visible span sets the resolution, not the range around it', () => {
		const { db, a } = setup();
		insertPlatterIo(db, [bucket(a, T0), bucket(a, T0 + B)]);
		const res = queryPlatterIo(db, { from: T0 - 3600, to: T0 + 3600, span: 3600 });
		expect(res.step_seconds).toBe(60);
		expect(res.disks[0]!.steps).toHaveLength(2);
		expect(res.recorded_to).toBe(T0 + 2 * B);
	});

	test('a wide range still caps the step count around a narrow span', () => {
		const { db } = setup();
		expect(queryPlatterIo(db, { from: T0 - 30 * 86_400, to: T0, span: 3600 }).step_seconds).toBe(
			platterStepSeconds((30 * 86_400) / 3),
		);
		expect(queryPlatterIo(db, { from: T0, to: T0 + 60 }).recorded_to).toBeNull();
	});

	test('drives come in id order with their steps in time order, across a gap and up to the exact end', () => {
		const { db, a, b } = setup();
		const step = platterStepSeconds(7 * 86_400);
		const day = Math.ceil(T0 / step) * step;
		const late = day + 5 * 86_400 - ((5 * 86_400) % step);
		insertPlatterIo(db, [
			bucket(b, day, { reads: 1 }),
			bucket(b, late, { reads: 2 }),
			bucket(a, late, { reads: 4 }),
			bucket(a, late + B, { reads: 8 }),
			bucket(a, late + 2 * B, { reads: 16 }),
		]);
		const res = queryPlatterIo(db, { from: day, to: late + 2 * B, span: 7 * 86_400 });
		expect(res.disks.map(d => [d.disk_id, d.steps.map(s => [s.at, s.reads])])).toEqual([
			[a, [[late, 12]]],
			[
				b,
				[
					[day, 1],
					[late, 2],
				],
			],
		]);
	});

	test('a drive with nothing recorded in the window is absent, not zero', () => {
		const { db, a } = setup();
		insertPlatterIo(db, [bucket(a, T0 - 7200)]);
		expect(queryPlatterIo(db, { from: T0, to: T0 + 3600 }).disks).toEqual([]);
	});
});
