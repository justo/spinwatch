import { describe, expect, test } from 'bun:test';
import type { DrivePower, FleetPower } from '@spinwatch/shared';
import { openMemoryDb } from '../../db';
import { insertPlatterIo, prunePlatterIo } from '../../db/queries/platterIo';
import { fleetPower } from '../../power/load';
import { EventStream } from '../../stream';
import { apiRoutes } from './index';

const H = 3600;
const T0 = 1_700_000_000 - (1_700_000_000 % H);
const NOW = Math.floor(Date.now() / 1000);

function setup(model = 'ST18000NT001-3LU101') {
	const db = openMemoryDb();
	db.prepare('INSERT INTO disks (id, serial, model, last_seen_at) VALUES (1, ?, ?, ?)').run('SERIAL123', model, NOW);
	db.prepare("INSERT INTO pool_memberships (disk_id, pool, device, joined_at) VALUES (1, 'tank', '/dev/sda', ?)").run(
		T0,
	);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(T0, NOW + 60);
	db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(NOW));
	const state = db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, ?)');
	state.run('ACTIVE', 'spinning', T0);
	state.run('STANDBY', 'sleep', T0 + H);
	state.run('ACTIVE', 'spinning', T0 + 3 * H);
	return { db, api: apiRoutes(db, new EventStream()) };
}

const minute = (start: number, io_ticks: number) => ({
	bucket_start: start,
	disk_id: 1,
	reset: false,
	reads: io_ticks > 0 ? 1 : 0,
	writes: 0,
	sectors_read: 0,
	sectors_written: 0,
	io_ticks,
	sampled_from: start,
	sampled_to: start + 60,
});

describe('platter_busy_hourly', () => {
	test('each newly stored minute adds to its hour once, and outlives platter_io', () => {
		const { db } = setup();
		insertPlatterIo(db, [minute(T0, 1000), minute(T0 + 60, 2000)]);
		insertPlatterIo(db, [minute(T0 + 60, 2000), minute(T0 + H, 500)]);
		prunePlatterIo(db, 1, T0 + 10 * 86_400);
		expect(db.prepare('SELECT * FROM platter_busy_hourly ORDER BY hour_start').all()).toEqual([
			{ hour_start: T0, disk_id: 1, io_ticks: 3000, measured_seconds: 120 },
			{ hour_start: T0 + H, disk_id: 1, io_ticks: 500, measured_seconds: 60 },
		]);
	});
});

describe('GET /disks/:id/power', () => {
	test('prices a window from stored states and busy time', async () => {
		const { db, api } = setup();
		insertPlatterIo(db, [minute(T0, 60_000)]);
		const res = await api.request(`http://x/disks/1/power?from=${T0}&to=${T0 + 4 * H}&bin=3600`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as DrivePower;
		expect(body.wattage_source).toBe('datasheet');
		expect(body.bins).toHaveLength(4);
		expect(body.totals.busy_seconds).toBe(60);
		expect(body.totals.saved_wh).toBeCloseTo(2 * (5.2 - 1));
		expect(body.totals.used_wh).toBeCloseTo((60 * 7.5) / H + (2 * H - 60) * (5.2 / H) + 2);
		expect(body.now.reading).toBe('ACTIVE');
		expect(body.now.since).toBe(T0 + 3 * H);
	});

	test('a pulled drive, or any drive while the probe is not recording, has no draw now', async () => {
		const { db, api } = setup();
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = 1').run(NOW - 86_400);
		const pulled = (await (await api.request(`http://x/disks/1/power?from=${T0}&to=${T0 + H}`)).json()) as DrivePower;
		expect(pulled.now).toEqual({ reading: null, since: null, watts: null, lower_bound: false });
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = 1').run(NOW);
		db.prepare("UPDATE config SET value = ? WHERE key = 'probe_last_contact'").run(String(NOW - 3600));
		const offline = (await (await api.request(`http://x/disks/1/power?from=${T0}&to=${T0 + H}`)).json()) as DrivePower;
		expect(offline.now.reading).toBeNull();
	});

	test('prices ATA active-or-idle using the published Idle A figure from hdddb', async () => {
		const { db, api } = setup('TOSHIBA MN10ACA20T');
		db.exec("DELETE FROM disk_states WHERE raw_state = 'STANDBY'");
		insertPlatterIo(db, [minute(T0, 60_000)]);
		const query = `from=${T0}&to=${T0 + H}`;

		const response = await api.request(`http://x/disks/1/power?${query}`);
		expect(response.status).toBe(200);
		const drive = (await response.json()) as DrivePower;
		expect(drive.totals.used_wh).toBeCloseTo((8.02 * 60 + 4.41 * (H - 60)) / H);
		expect(drive.totals.unpriced).toEqual([]);
		expect(drive.levels).toContainEqual({ state: 'IDLE', watts: 4.41, used: true });
		expect(drive.now.watts).toBe(4.41);

		const fleet = (await (await api.request(`http://x/power?${query}`)).json()) as FleetPower;
		expect(fleet.drives[0]!.totals.used_wh).toBeCloseTo(drive.totals.used_wh!);
	});

	test.each(['HGST HDN724040ALE640', 'MODEL-UNKNOWN'])(
		'estimates missing watts across fleet and drive for %s',
		async model => {
			const { db, api } = setup(model);
			db.prepare('DELETE FROM disk_states WHERE recorded_at = ?').run(T0 + 3 * H);
			insertPlatterIo(db, [minute(T0, 60_000)]);
			const query = `from=${T0}&to=${T0 + 3 * H}`;
			const strict = (await (await api.request(`http://x/disks/1/power?${query}`)).json()) as DrivePower;
			expect(strict.totals.saved_wh).toBeNull();
			expect(strict.now.watts).toBeNull();

			const drive = (await (await api.request(`http://x/disks/1/power?${query}&estimate=1`)).json()) as DrivePower;
			const fleet = (await (await api.request(`http://x/power?${query}&estimate=1`)).json()) as FleetPower;
			const standby = drive.states.find(r => r.priced_as === 'STANDBY')!;
			const idle = drive.states.find(r => r.priced_as === 'IDLE')!;
			const active = drive.states.find(r => r.priced_as === 'ACTIVE')!;
			expect(standby.typical).toBe(true);
			expect(standby.estimate_basis).toContain('ratio');
			expect(drive.levels).toContainEqual({
				state: 'STANDBY',
				watts: standby.watts,
				used: true,
				typical: true,
				estimate_basis: standby.estimate_basis,
				estimate_source: standby.estimate_source,
			});
			expect(drive.now.watts).toBe(standby.watts);
			expect(drive.totals.saved_wh).toBeGreaterThan(0);
			expect(drive.totals.saved_wh).toBeCloseTo(2 * (idle.watts! - standby.watts!));
			expect(fleet.drives[0]?.now).toEqual(drive.now);
			expect(fleet.drives[0]?.totals.used_wh).toBeCloseTo(drive.totals.used_wh!);
			expect(fleet.drives[0]?.totals.saved_wh).toBeCloseTo(drive.totals.saved_wh!);
			expect(drive.now.typical).toBe(true);
			expect(fleet.drives[0]?.totals.typical).toEqual(drive.totals.typical);
			expect(fleet.drives[0]?.totals.typical).toMatchObject({ used: true, saved: true });
			expect(fleet.drives[0]?.totals.typical?.no_standby).toBe(model.startsWith('HGST') ? undefined : true);
			if (model.startsWith('HGST')) {
				expect(idle).toMatchObject({ watts: 6.9 });
				expect(active).toMatchObject({ watts: 8.8 });
				expect(active.typical).toBeUndefined();
			}
		},
	);

	test('stops charging energy after the drive was last observed', async () => {
		const { db, api } = setup();
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = 1').run(T0 + 2 * H);
		const res = await api.request(`http://x/disks/1/power?from=${T0}&to=${T0 + 4 * H}`);
		const body = (await res.json()) as DrivePower;
		expect(body.totals.observed_seconds).toBe(2 * H);
		expect(body.totals.standby_seconds).toBe(H);
		expect(body.totals.used_wh).toBeCloseTo(6.2);
	});

	test('from=all starts at the first reading; day bins follow the time zone', async () => {
		const { api } = setup();
		const body = (await (
			await api.request(`http://x/disks/1/power?from=all&to=${T0 + 3 * 86_400}&bin=day&tz=UTC`)
		).json()) as DrivePower;
		expect(body.from).toBe(T0);
		expect(body.bins.length).toBeGreaterThanOrEqual(3);
		expect(body.bins[1]!.from % 86_400).toBe(0);
	});

	test('refuses bad parameters', async () => {
		const { api } = setup();
		for (const q of [
			'bin=10',
			'bin=day&to=8640000000001',
			'bin=day&tz=Nowhere/Place',
			`from=${T0}&to=${T0}`,
			`from=0&to=${T0}&bin=60`,
		]) {
			expect((await api.request(`http://x/disks/1/power?${q}`)).status).toBe(400);
		}
		expect((await api.request('http://x/disks/9/power')).status).toBe(404);
	});
});

describe('GET /power', () => {
	test('one entry per active drive, with 24 hourly bins', async () => {
		const { api } = setup();
		const body = (await (await api.request(`http://x/power?from=${T0}&to=${T0 + 4 * H}`)).json()) as FleetPower;
		expect(body.drives).toHaveLength(1);
		expect(body.drives[0]!.day).toHaveLength(24);
		expect(body.drives[0]!.totals.saved_wh).toBeCloseTo(2 * 4.2);
		expect(body.drives[0]!.totals.typical).toBeUndefined();
		expect(body.drives[0]!.now.typical).toBeUndefined();
	});

	test('tracks typical wattage used only by the last awake state before the range', async () => {
		const { db, api } = setup();
		db.exec('DELETE FROM disk_states');
		const state = db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, ?)');
		state.run('IDLE_C', 'low_power', NOW - 48 * H);
		state.run('STANDBY', 'sleep', NOW - 36 * H);
		const query = `from=${NOW - 24 * H}&to=${NOW}`;
		const strict = (await (await api.request(`http://x/power?${query}`)).json()) as FleetPower;
		const estimated = (await (await api.request(`http://x/power?${query}&estimate=1`)).json()) as FleetPower;
		const drive = (await (await api.request(`http://x/disks/1/power?${query}&estimate=1`)).json()) as DrivePower;

		expect(strict.drives[0]?.totals.saved_wh).toBeNull();
		expect(estimated.drives[0]?.totals.saved_wh).toBeCloseTo(38.4);
		expect(estimated.drives[0]?.totals.typical).toEqual({ saved: true, no_standby: true });
		expect(estimated.drives[0]?.now.typical).toBeUndefined();
		expect(drive.totals.baseline).toMatchObject({ state: 'IDLE_C', typical: true });
		expect(drive.totals.typical).toEqual({ saved: true, no_standby: true });
		expect(drive.states.some(row => row.typical)).toBe(false);
		expect(drive.bins[0]?.typical).toEqual({ saved: true, no_standby: true });
	});

	test('keeps historical estimates out of the last 24 hours and current draw', async () => {
		const { db, api } = setup('HGST HDN724040ALE640');
		const state = db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, ?, ?, ?)');
		state.run('STANDBY', 'sleep', NOW - 72 * H);
		state.run('ACTIVE', 'spinning', NOW - 48 * H);
		const query = `from=${NOW - 365 * 24 * H}&to=${NOW}`;
		const strict = (await (await api.request(`http://x/power?${query}`)).json()) as FleetPower;
		const estimated = (await (await api.request(`http://x/power?${query}&estimate=1`)).json()) as FleetPower;

		expect(estimated.drives[0]?.totals.typical).toEqual({ used: true, saved: true });
		expect(estimated.drives[0]?.day).toEqual(strict.drives[0]?.day);
		expect(estimated.drives[0]?.now).toEqual(strict.drives[0]?.now);
	});
});

describe('GET /disks/:id/io', () => {
	test('serves hourly, daily and weekly bins, and refuses anything else', async () => {
		const { api } = setup();
		const hourly = (await (await api.request(`http://x/disks/1/io?from=${T0}&to=${T0 + 4 * H}`)).json()) as {
			edges: number[];
			pool: string;
		};
		expect(hourly.edges).toHaveLength(5);
		expect(hourly.pool).toBe('tank');
		const weekly = (await (
			await api.request(`http://x/disks/1/io?from=${T0}&to=${T0 + 60 * 86_400}&bin=week&tz=UTC`)
		).json()) as { edges: number[] };
		expect(weekly.edges.length).toBeGreaterThanOrEqual(9);
		expect(weekly.edges.length).toBeLessThanOrEqual(11);
		for (const q of ['bin=day&tz=Nowhere/Place', 'bin=month', `from=0&to=${T0}`]) {
			expect((await api.request(`http://x/disks/1/io?${q}`)).status).toBe(400);
		}
		expect((await api.request('http://x/disks/9/io')).status).toBe(404);
	});
});

describe('fleetPower over hourly busy time', () => {
	test('the current hour prices its busy minutes whole, not spread over the full hour', () => {
		const db = openMemoryDb();
		const hs = T0 + 10 * H;
		const now = hs + 600;
		const from = hs - 2 * 86_400;
		db.prepare('INSERT INTO disks (id, serial, model, last_seen_at) VALUES (1, ?, ?, ?)').run(
			'SERIAL123',
			'ST18000NT001-3LU101',
			now,
		);
		db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(from, now + 60);
		db.prepare(
			"INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (1, 'ACTIVE', 'spinning', ?)",
		).run(from);
		insertPlatterIo(db, [minute(hs, 60_000)]);
		const used = fleetPower(db, [1], { from, to: now }, now).drives[0]!.totals.used_wh;
		expect(used).toBeCloseTo(((now - from) * 5.2 + 60 * (7.5 - 5.2)) / H);
	});
});
