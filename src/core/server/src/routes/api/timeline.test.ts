import { describe, test, expect } from 'bun:test';
import type { DrivePower, PlatterIoResponse, TimelineStatesResponse, TimelineWake } from '@spinwatch/shared';
import { insertWake, openMemoryDb, registerDisk } from '../../db';
import { insertPlatterIo } from '../../db/queries/platterIo';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';
import { recordMaintenance } from '../../poller/maintenance';
import { readRegistry, reconcileScheduledTasks } from '../../db/queries/scheduledTasks';
import { readJobs, upsertJobs } from '../../db/queries/middlewareJobs';

const T = 1_700_000_000;

function app() {
	const db = openMemoryDb();
	recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
	return { db, api: apiRoutes(db, new EventStream()) };
}

const get = (a: ReturnType<typeof app>, path: string) => a.api.request(`http://x${path}`);

describe('GET /timeline/wakes', () => {
	test('serves recorded wakes in the window, attributed or not, agreeing with Power', async () => {
		const a = app();
		const [d1, d2] = ['/dev/sda', '/dev/sdb'].map((device, i) =>
			registerDisk(a.db, { device, pool: 'tank', model: 'M', serial: `SERIAL${i}`, spec_id: null }, T - 5000),
		);
		const wake = (woken_at: number, devices: string[], pool: string | null = 'tank') =>
			insertWake(a.db, { pool, woken_at, disks: devices.map(device => ({ device })) });
		wake(T - 1, ['/dev/sda']);
		wake(T, ['/dev/sda', '/dev/sdb']);
		wake(T + 50, ['/dev/sda'], null);
		wake(T + 101, ['/dev/sda']);

		const res = await get(a, `/timeline/wakes?from=${T}&to=${T + 100}`);
		const body = (await res.json()) as TimelineWake[];
		expect(body.map(w => ({ ...w, id: 0 }))).toEqual([
			{ id: 0, woken_at: T, pool: 'tank', disk_ids: [d1!, d2!] },
			{ id: 0, woken_at: T + 50, pool: null, disk_ids: [d1!] },
		]);
		const power = (await (await get(a, `/disks/${d1}/power?from=${T}&to=${T + 100}`)).json()) as DrivePower;
		expect(body.filter(w => w.disk_ids.includes(d1!))).toHaveLength(power.totals.wakes);
	});
});

describe('GET /zfs/maintenance', () => {
	test('serves spans overlapping the window', async () => {
		const a = app();
		const res = await get(a, `/zfs/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { kind: string; woke_disk: number }[];
		expect(body).toHaveLength(1);
		expect(body[0]!.kind).toBe('scrub');
		expect(body[0]!.woke_disk).toBe(0);
	});

	// T is 22:13:20 UTC: a daily 22:13 scrub schedule on pool2 started this span.
	test('names the scheduled task a span started on (#236)', async () => {
		const a = app();
		const schedule = { minute: '13', hour: '22', dom: '*', month: '*', dow: '*' };
		reconcileScheduledTasks(
			a.db,
			readRegistry({
				timezone: 'UTC',
				covered: ['scrub'],
				tasks: [{ kind: 'scrub', id: 3, name: '', datasets: ['pool2'], threshold_days: 35, schedule }],
			})!,
			T,
		);
		const res = await get(a, `/zfs/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`);
		const body = (await res.json()) as { scheduled: { name: string; schedule: string } | null }[];
		expect(body[0]!.scheduled).toMatchObject({ name: 'Scrub of pool2', schedule: 'daily 22:13, threshold 35 days' });
	});

	test('a scrub someone started at the scheduled minute is not scheduled (#237)', async () => {
		const a = app();
		const schedule = { minute: '13', hour: '22', dom: '*', month: '*', dow: '*' };
		reconcileScheduledTasks(
			a.db,
			readRegistry({
				timezone: 'UTC',
				covered: ['scrub'],
				tasks: [{ kind: 'scrub', id: 3, datasets: ['pool2'], schedule }],
			})!,
			T,
		);
		upsertJobs(
			a.db,
			readJobs({
				jobs: [
					{
						id: 41,
						method: 'pool.scrub.scrub',
						kind: 'scrub',
						pool: 'pool2',
						state: 'RUNNING',
						started_at: new Date((T - 5) * 1000).toISOString(),
						initiator: { type: 'LOGIN_PASSWORD' },
					},
				],
			}),
		);
		const res = await get(a, `/zfs/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`);
		const body = (await res.json()) as { scheduled: unknown; job?: unknown }[];
		expect(body[0]!.scheduled).toBeNull();
		expect(body[0]!.job).toBeUndefined();
	});

	test('an unscheduled span carries scheduled: null', async () => {
		const res = await get(app(), `/zfs/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`);
		const body = (await res.json()) as { scheduled: unknown }[];
		expect(body[0]!.scheduled).toBeNull();
	});

	// #202 put database export/import/reset on POST /maintenance/*. These mean
	// entirely different things, so they must not share a prefix — this pins the
	// separation rather than trusting that method-only disambiguation holds.
	test('does not answer at the database-maintenance prefix', async () => {
		const a = app();
		expect((await get(a, `/maintenance?pool=pool2&from=${T - 100}&to=${T + 100}`)).status).toBe(404);
	});

	test('leaves the database-maintenance routes reachable', async () => {
		const a = app();
		// No auth config is mounted here, so this refuses rather than running —
		// which is still proof the route exists and is not shadowed.
		expect((await a.api.request('http://x/maintenance/export', { method: 'POST' })).status).not.toBe(404);
	});
});

describe('GET /platter-io (#402)', () => {
	test('serves each drive’s platter I/O over the window', async () => {
		const a = app();
		const diskId = registerDisk(a.db, { device: '/dev/sda', pool: 'pool2', serial: 'SERIAL123' });
		insertPlatterIo(a.db, [
			{
				bucket_start: T - 20,
				disk_id: diskId,
				reset: false,
				reads: 0,
				writes: 7,
				sectors_read: 0,
				sectors_written: 56,
				io_ticks: 4,
				sampled_from: T - 20,
				sampled_to: T + 40,
			},
		]);
		const res = await get(a, `/platter-io?from=${T - 3600}&to=${T + 60}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as PlatterIoResponse;
		expect(body.bucket_seconds).toBe(60);
		expect(body.step_seconds).toBe(60);
		expect(body.disks).toEqual([
			{
				disk_id: diskId,
				steps: [{ at: T - 20, reads: 0, writes: 7, sectors_read: 0, sectors_written: 56, measured: 1, reset: 0 }],
			},
		]);
	});

	test('takes its resolution from span, not from the range around it', async () => {
		const wide = await get(app(), `/platter-io?from=${T - 86_400}&to=${T}`);
		expect(((await wide.json()) as PlatterIoResponse).step_seconds).toBe(240);
		const zoomed = await get(app(), `/platter-io?from=${T - 7200}&to=${T}&span=3600`);
		expect(((await zoomed.json()) as PlatterIoResponse).step_seconds).toBe(60);
	});

	test('a window with nothing recorded serves no drives', async () => {
		const res = await get(app(), `/platter-io?from=${T}&to=${T + 60}`);
		expect(((await res.json()) as PlatterIoResponse).disks).toEqual([]);
	});
});

describe('GET /timeline/states', () => {
	const TILE = 3600;
	const F = T - (T % TILE);
	const states = (a: ReturnType<typeof app>, q: string) => get(a, `/timeline/states?${q}`);

	test('serves tiles with the code table, epoch and a settled horizon behind now', async () => {
		const a = app();
		registerDisk(a.db, { device: '/dev/sda', pool: 'tank' });
		const res = await states(a, `disks=1&from=${F}&to=${F + 2 * TILE}&tile=${TILE}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as TimelineStatesResponse;
		expect(body.tiles.map(t => t.from)).toEqual([F, F + TILE]);
		expect(body.states).toContain('standby');
		expect(body.tile).toBe(TILE);
		expect(body.epoch).toMatch(/^[0-9a-f]{8}:\d+$/);
		expect(body.settled_to).toBe(body.now - 30 - 300);
	});

	test('an unknown disk starts null with no rows', async () => {
		const a = app();
		const body = (await (
			await states(a, `disks=99&from=${F}&to=${F + TILE}&tile=${TILE}`)
		).json()) as TimelineStatesResponse;
		expect(body.tiles[0]!.disks['99']).toEqual({ start: null, t: [], s: [], truncated: false });
	});

	for (const [why, q] of [
		['missing disks', `from=${F}&to=${F + TILE}&tile=${TILE}`],
		['a non-numeric disk', `disks=1,x&from=${F}&to=${F + TILE}&tile=${TILE}`],
		['disk 0', `disks=0&from=${F}&to=${F + TILE}&tile=${TILE}`],
		[
			'too many disks',
			`disks=${Array.from({ length: 65 }, (_, i) => i + 1).join(',')}&from=${F}&to=${F + TILE}&tile=${TILE}`,
		],
		['a tile under 5 minutes', `disks=1&from=${F}&to=${F + 240}&tile=240`],
		['a tile not in whole minutes', `disks=1&from=0&to=301&tile=301`],
		['a negative from', `disks=1&from=-3600&to=0&tile=${TILE}`],
		['a misaligned from', `disks=1&from=${F + 1}&to=${F + TILE}&tile=${TILE}`],
		['to before from', `disks=1&from=${F}&to=${F}&tile=${TILE}`],
		['more than 32 tiles', `disks=1&from=${F}&to=${F + 33 * TILE}&tile=${TILE}`],
		['a float', `disks=1&from=${F}.5&to=${F + TILE}&tile=${TILE}`],
		['an integer past 2^53', `disks=1&from=99999999999999999999&to=${F + TILE}&tile=${TILE}`],
	] as const) {
		test(`400 for ${why}`, async () => {
			const res = await states(app(), q);
			expect(res.status).toBe(400);
			expect(((await res.json()) as { error: string }).error).toMatch(/^invalid /);
		});
	}
});
