import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { openMemoryDb, registerDisk, insertState } from '../index';
import { upsertConfig } from './config';
import { listActiveDisks } from './disks';
import { disabledPools, listPoolMonitoring, setPoolMonitored, UNMONITORED_STATE } from './poolMonitoring';
import { monitoredPools } from '../../poller/alerts/monitoredPools';
import { EventStream } from '../../stream';
import { apiRoutes } from '../../routes/api';

function seeded() {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
	registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'S-B' });
	registerDisk(db, { device: '/dev/sdc', pool: 'pool2', serial: 'S-C' });
	// The probe's /pools covers SSD pools, which never register a membership.
	upsertConfig(db, {
		pool_status: JSON.stringify({
			tank: { health: 'ONLINE' },
			pool2: { health: 'DEGRADED' },
			'boot-pool': { health: 'ONLINE' },
		}),
	});
	return db;
}

describe('listPoolMonitoring', () => {
	test('lists every pool any source names, with its state', () => {
		expect(listPoolMonitoring(seeded())).toEqual([
			{ pool: 'boot-pool', state: 'flash_only', drives: 0, health: 'ONLINE' },
			{ pool: 'pool2', state: 'monitored', drives: 1, health: 'DEGRADED' },
			{ pool: 'tank', state: 'monitored', drives: 2, health: 'ONLINE' },
		]);
	});

	test('each source alone lists its pool', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		upsertConfig(db, { pool_status: JSON.stringify({ fast: { health: 'ONLINE' } }) });
		setPoolMonitored(db, 'pool2', false, 1000);
		expect(listPoolMonitoring(db)).toEqual([
			{ pool: 'fast', state: 'flash_only', drives: 0, health: 'ONLINE' },
			{ pool: 'pool2', state: 'disabled', drives: 0, health: null },
			{ pool: 'tank', state: 'monitored', drives: 1, health: null },
		]);
	});

	test('a switched-off pool reads disabled and stays listed', () => {
		const db = seeded();
		setPoolMonitored(db, 'tank', false, 1000);
		expect(listPoolMonitoring(db).find(p => p.pool === 'tank')?.state).toBe('disabled');
	});
});

describe('setPoolMonitored', () => {
	test('switching off stamps UNMONITORED on each member, once', () => {
		const db = seeded();
		setPoolMonitored(db, 'tank', false, 1000);
		setPoolMonitored(db, 'tank', false, 2000);
		const rows = db.prepare('SELECT raw_state, tier, recorded_at FROM disk_states ORDER BY disk_id').all() as {
			raw_state: string;
			tier: string;
			recorded_at: number;
		}[];
		expect(rows).toEqual([
			{ raw_state: UNMONITORED_STATE, tier: 'unreadable', recorded_at: 1000 },
			{ raw_state: UNMONITORED_STATE, tier: 'unreadable', recorded_at: 1000 },
		]);
	});

	test('switching back on clears the flag, stamps no state, and re-dates last_seen_at', () => {
		const db = seeded();
		setPoolMonitored(db, 'tank', false, 1000);
		setPoolMonitored(db, 'tank', true, 2000);
		expect(disabledPools(db).size).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS n FROM disk_states').get() as { n: number }).n).toBe(2);
		const seen = db
			.prepare(
				"SELECT d.last_seen_at AS at FROM disks d JOIN pool_memberships pm ON pm.disk_id = d.id WHERE pm.pool = 'tank'",
			)
			.all() as { at: number }[];
		expect(seen.map(r => r.at)).toEqual([2000, 2000]);
	});
});

describe('a switched-off pool', () => {
	test('leaves monitoredPools, so every pool-scoped rule skips it', () => {
		const db = seeded();
		setPoolMonitored(db, 'tank', false, 1000);
		expect([...monitoredPools(db)]).toEqual(['pool2']);
	});

	test('leaves /disks', () => {
		const db = seeded();
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', 900);
		setPoolMonitored(db, 'tank', false, 1000);
		const devices = (listActiveDisks(db, null) as { device: string }[]).map(d => d.device);
		expect(devices).toEqual(['/dev/sdc']);
	});
});

describe('/api/pools/monitoring', () => {
	function app() {
		const db = seeded();
		const a = new Hono();
		a.route('/api', apiRoutes(db, new EventStream()));
		return { a, db };
	}
	const put = (a: Hono, pool: string, body: unknown) =>
		a.request(`/api/pools/monitoring/${pool}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});

	test('GET lists the inventory', async () => {
		const res = await app().a.request('/api/pools/monitoring');
		expect(res.status).toBe(200);
		expect(((await res.json()) as { pool: string }[]).map(p => p.pool)).toEqual(['boot-pool', 'pool2', 'tank']);
	});

	test('PUT switches a pool off and back on', async () => {
		const { a, db } = app();
		const stateOf = async (res: Response) =>
			((await res.json()) as { pool: string; state: string }[]).find(p => p.pool === 'tank')?.state;
		const off = await put(a, 'tank', { monitored: false });
		expect(off.status).toBe(200);
		expect(await stateOf(off)).toBe('disabled');
		expect(disabledPools(db).has('tank')).toBe(true);

		expect(await stateOf(await put(a, 'tank', { monitored: true }))).toBe('monitored');
	});

	test('PUT refuses a flash-only pool, an unknown pool and a bad body', async () => {
		const { a } = app();
		expect((await put(a, 'boot-pool', { monitored: false })).status).toBe(409);
		expect((await put(a, 'nope', { monitored: false })).status).toBe(404);
		expect((await put(a, 'tank', { monitored: 'no' })).status).toBe(400);
	});
});
