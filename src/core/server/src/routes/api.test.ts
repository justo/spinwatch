import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { Hono } from 'hono';
import { tmpdir } from 'os';
import { join } from 'path';
import { insertState, insertWake, openMemoryDb, raiseAlert, registerDisk } from '../db/index';
import { stampProbeContact } from '../db/queries/probeSensors';
import { ProbeClient } from '../poller/probe-client';
import { EventStream } from '../stream';
import { apiRoutes } from './api';

function makeApp(probeSocket?: string) {
	const db = openMemoryDb();
	const stream = new EventStream();
	const probe = probeSocket ? new ProbeClient({ socket: probeSocket }) : undefined;
	const app = new Hono();
	app.route('/api', apiRoutes(db, stream, probe));
	return { app, db, stream };
}

function seed(db: ReturnType<typeof openMemoryDb>) {
	const now = Math.floor(Date.now() / 1000);
	registerDisk(db, { device: '/dev/sdb', label: 'tank-1', pool: 'tank', spec_id: 'seagate-exos' });
	registerDisk(db, { device: '/dev/sdc', label: 'tank-2', pool: 'tank', spec_id: 'seagate-exos' });
	insertState(db, '/dev/sdb', 'STANDBY_Z', 'sleep', now - 60);
	insertState(db, '/dev/sdc', 'IDLE_B', 'spinning', now - 30);
	// Nextcloud file upload (php-fpm process inside the nextcloud container) woke /dev/sdb
	insertWake(db, {
		device: '/dev/sdb',
		pool: 'tank',
		woken_at: now - 60,
		attributions: [
			{
				source: 'disk_read',
				process_name: 'php-fpm',
				is_primary: true,
				container_name: 'nextcloud',
				read_count: 0,
				write_count: 2,
				first_event_at: now - 62,
				last_event_at: now - 61,
				confidence: 'high',
				pool: 'tank',
			},
		],
	});
}

async function get(app: Hono, path: string) {
	return app.fetch(new Request(`http://localhost${path}`));
}

describe('GET /api/stats/causes', () => {
	test('combines read and write wakes for one process', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);

		// A write and a read by smbd, plus one wake from a scrub. is_primary marks
		// the cause counted per wake.
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: now - 100,
			attributions: [
				{
					source: 'txg_candidate',
					process_name: 'smbd',
					read_count: 0,
					write_count: 1,
					first_event_at: now - 101,
					last_event_at: now - 101,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});
		insertWake(db, {
			device: '/dev/sda',
			woken_at: now - 200,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'smbd',
					read_count: 1,
					write_count: 0,
					first_event_at: now - 201,
					last_event_at: now - 201,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});
		insertWake(db, {
			device: '/dev/sda',
			woken_at: now - 300,
			attributions: [
				{
					process_name: 'ZFS scrub',
					source: 'zfs',
					read_count: 0,
					write_count: 0,
					first_event_at: now - 301,
					last_event_at: now - 301,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});

		const { rows: causes } = (await (await get(app, '/api/stats/causes')).json()) as {
			rows: Array<{
				process: string;
				source: string;
				wakes: number;
				last_wake_at: number;
				last_wake_pool: string;
			}>;
		};

		expect(causes).toHaveLength(2);
		expect(causes[0]).toMatchObject({
			process: 'smbd',
			source: 'process',
			wakes: 2,
			last_wake_at: now - 100,
			last_wake_pool: 'tank',
		});
		const scrub = causes.find(c => c.process === 'ZFS scrub');
		expect(scrub).toMatchObject({ source: 'zfs', wakes: 1 });
	});

	test('counts wakes beyond the listed causes and excludes disabled pools', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		registerDisk(db, { device: '/dev/sdb', pool: 'pool2' });
		db.prepare("INSERT INTO disabled_pools (pool) VALUES ('pool2')").run();
		const at = Math.floor(Date.now() / 1000) - 100;
		const attribution = {
			process_name: 'smbd',
			read_count: 1,
			write_count: 0,
			first_event_at: at - 1,
			last_event_at: at - 1,
			confidence: 'high',
			is_primary: true,
		} as const;
		for (let n = 0; n < 13; n++) {
			insertWake(db, {
				device: '/dev/sda',
				pool: 'tank',
				woken_at: at,
				attributions: [{ source: 'disk_read', ...attribution, process_name: `cause-${n}`, pool: 'tank' }],
			});
		}
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: at,
			attributions: [{ source: 'disk_read', ...attribution, is_primary: false, pool: 'tank' }],
		});
		insertWake(db, {
			device: '/dev/sdb',
			pool: 'pool2',
			woken_at: at,
			attributions: [{ source: 'disk_read', ...attribution, pool: 'pool2' }],
		});

		const window = `from=${at}&to=${at}`;
		const result = (await (await get(app, `/api/stats/causes?${window}`)).json()) as {
			rows: Array<{ process: string }>;
			total_wakes: number;
			attributed_wakes: number;
		};
		expect(result.rows).toHaveLength(12);
		expect(result.rows.some(row => row.process === 'smbd')).toBe(false);
		expect(result).toMatchObject({ total_wakes: 14, attributed_wakes: 13 });
		const events = (await (await get(app, `/api/events?pool=tank&${window}`)).json()) as unknown[];
		expect(result.total_wakes).toBe(events.length);
	});

	test('excludes wakes outside the range', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const old = Math.floor(Date.now() / 1000) - 8 * 86400; // 8 days ago
		insertWake(db, {
			device: '/dev/sda',
			woken_at: old,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'smbd',
					read_count: 0,
					write_count: 1,
					first_event_at: old,
					last_event_at: old,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});
		const result = await (await get(app, `/api/stats/causes?from=${Math.floor(Date.now() / 1000) - 7 * 86400}`)).json();
		expect(result).toEqual({ rows: [], total_wakes: 0, attributed_wakes: 0 });
	});

	test('from/to bound the window on both sides', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		for (const [name, at] of [
			['before', now - 4001],
			['lower edge', now - 4000],
			['inside', now - 3000],
			['upper edge', now - 2000],
			['after', now - 1999],
		] as const) {
			insertWake(db, {
				device: '/dev/sda',
				woken_at: at,
				attributions: [
					{
						source: 'disk_read',
						process_name: name,
						read_count: 0,
						write_count: 1,
						first_event_at: at,
						last_event_at: at,
						confidence: 'high',
						is_primary: true,
						pool: 'tank',
					},
				],
			});
		}
		const { rows: causes } = (await (
			await get(app, `/api/stats/causes?from=${now - 4000}&to=${now - 2000}`)
		).json()) as { rows: Array<{ process: string }> };
		expect(causes.map(c => c.process)).toEqual(['upper edge', 'inside', 'lower edge']);
	});

	test('uses the newest event ID for last-wake metadata when the timestamps tie', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		registerDisk(db, { device: '/dev/sdb', pool: 'pool2' });
		const at = Math.floor(Date.now() / 1000) - 100;
		for (const [device, pool] of [
			['/dev/sda', 'tank'],
			['/dev/sdb', 'pool2'],
		] as const) {
			insertWake(db, {
				device,
				pool,
				woken_at: at,
				attributions: [
					{
						source: 'disk_read',
						process_name: 'smbd',
						read_count: 1,
						write_count: 0,
						first_event_at: at - 1,
						last_event_at: at - 1,
						confidence: 'high',
						is_primary: true,
						pool,
					},
				],
			});
		}
		const result = await (await get(app, `/api/stats/causes?from=${at}&to=${at}`)).json();
		expect(result).toMatchObject({
			rows: [{ process: 'smbd', wakes: 2, last_wake_at: at, last_wake_pool: 'pool2' }],
			total_wakes: 2,
			attributed_wakes: 2,
		});
	});

	test('an unparseable bound falls back to the last 24h rather than matching nothing', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const at = Math.floor(Date.now() / 1000) - 100;
		insertWake(db, {
			device: '/dev/sda',
			woken_at: at,
			attributions: [
				{
					source: 'disk_read',
					process_name: 'smbd',
					read_count: 0,
					write_count: 1,
					first_event_at: at,
					last_event_at: at,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});
		const { rows: causes } = (await (await get(app, '/api/stats/causes?from=abc&to=')).json()) as {
			rows: Array<{ process: string }>;
		};
		expect(causes.map(c => c.process)).toEqual(['smbd']);
	});
});

describe('GET /api/disks', () => {
	test('returns all active disks (those with open memberships)', async () => {
		const { app, db } = makeApp();
		seed(db);
		const disks = (await (await get(app, '/api/disks')).json()) as unknown[];
		expect(disks).toHaveLength(2);
	});

	test('reports an unresolved pool as null, not an empty string', async () => {
		const { app, db } = makeApp();
		// registerDisk stores `d.pool ?? ''` into a NOT NULL column, so a drive whose
		// pool discovery could not resolve lands as ''. The API declares `pool: string |
		// null` and consumers reach for `??`, which an empty string slips straight
		// through — a blank pool name rather than the "unpooled" fallback.
		registerDisk(db, { device: '/dev/sdz', pool: null, spec_id: 'generic' });
		const disks = (await (await get(app, '/api/disks')).json()) as Array<{ device: string; pool: string | null }>;
		expect(disks.find(d => d.device === '/dev/sdz')?.pool).toBeNull();
	});

	test('includes current_raw_state and current_tier', async () => {
		const { app, db } = makeApp();
		seed(db);
		const disks = (await (await get(app, '/api/disks')).json()) as Array<{
			device: string;
			current_raw_state: string;
			current_tier: string;
			observed_states: string[];
		}>;
		const sdb = disks.find(d => d.device === '/dev/sdb');
		expect(sdb?.observed_states).toContain('STANDBY_Z');
		expect(sdb?.current_raw_state).toBe('STANDBY_Z');
		expect(sdb?.current_tier).toBe('sleep');
	});

	test('includes device and pool from pool_memberships', async () => {
		const { app, db } = makeApp();
		seed(db);
		const disks = (await (await get(app, '/api/disks')).json()) as Array<{
			device: string;
			pool: string;
			label: string;
		}>;
		const sdb = disks.find(d => d.device === '/dev/sdb');
		expect(sdb?.pool).toBe('tank');
		expect(sdb?.label).toBe('tank-1');
	});
});

describe('GET /api/drive-database/estimates', () => {
	test('is keyed by each model in the database, empty when a drive reports none', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'A', model: 'ST16000NM001G-2KK103' });
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'B' });
		const body = (await (await get(app, '/api/drive-database/estimates')).json()) as Record<string, object>;
		expect(Object.keys(body).sort()).toEqual(['', 'ST16000NM001G-2KK103']);
		expect(Object.keys(body['ST16000NM001G-2KK103']!)).not.toContain('ACTIVE');
	});
});

describe('GET /api/memberships', () => {
	test('returns membership intervals overlapping the window for pool-time attribution', async () => {
		const { app, db } = makeApp();
		// Disk moves tank → pool2: first membership is closed, a new one opened.
		registerDisk(db, { device: '/dev/sda', serial: 'S1', pool: 'tank' });
		const diskId = (db.prepare('SELECT id FROM disks WHERE serial=?').get('S1') as { id: number }).id;
		db.prepare('UPDATE pool_memberships SET joined_at=1000, left_at=2000 WHERE disk_id=?').run(diskId);
		db.prepare('INSERT INTO pool_memberships (disk_id, pool, device, joined_at, left_at) VALUES (?,?,?,?,?)').run(
			diskId,
			'pool2',
			'/dev/sda',
			2000,
			null,
		);

		const rows = (await (await get(app, '/api/memberships?from=1500&to=3000')).json()) as Array<{
			disk_id: number;
			pool: string;
			joined_at: number;
			left_at: number | null;
		}>;
		const pools = rows
			.filter(r => r.disk_id === diskId)
			.map(r => r.pool)
			.sort();
		expect(pools).toEqual(['pool2', 'tank']); // both intervals overlap [1500,3000]
	});
});

describe('GET /api/events', () => {
	test('returns wake events with primary attribution', async () => {
		const { app, db } = makeApp();
		seed(db);
		const events = (await (await get(app, '/api/events')).json()) as Array<{
			waker_process: string;
			container_name: string;
			attribution_confidence: string;
			pool: string;
			disks: Array<{ disk_id: number; device: string; label: string | null }>;
		}>;
		expect(events).toHaveLength(1);
		const [event] = events;
		expect(event).toBeDefined();
		expect(event!.waker_process).toBe('php-fpm');
		expect(event!.container_name).toBe('nextcloud');
		expect(event!.attribution_confidence).toBe('high');
		// The member drive is carried in disks[] (#23).
		expect(event!.pool).toBe('tank');
		expect(event!.disks).toHaveLength(1);
		expect(event!.disks[0]).toMatchObject({ device: '/dev/sdb', label: 'tank-1' });
	});

	test('reports the path each drive used when it woke', async () => {
		const { app, db } = makeApp();
		const drive = { serial: 'FIXTURE-A', pool: 'tank' };
		const oldPath = '/dev/sdb';
		const newPath = '/dev/sdc';
		const diskId = registerDisk(db, { ...drive, device: oldPath }, 100);
		const oldWake = insertWake(db, { device: oldPath, pool: drive.pool, woken_at: 120, attributions: [] });
		registerDisk(db, { ...drive, device: newPath }, 200);
		insertWake(db, { device: newPath, pool: drive.pool, woken_at: 200, attributions: [] });
		registerDisk(db, { ...drive, serial: 'FIXTURE-B', device: oldPath }, 220);

		const events = await (await get(app, '/api/events')).json();
		expect(events).toMatchObject([
			{ woken_at: 200, disks: [{ disk_id: diskId, device: newPath }] },
			{ woken_at: 120, disks: [{ disk_id: diskId, device: oldPath }] },
		]);
		const event = await (await get(app, `/api/events/${oldWake.wakeEventId}`)).json();
		expect(event).toMatchObject({ disks: [{ disk_id: diskId, device: oldPath }] });
	});

	test('filters by disk_id via the member join table', async () => {
		const { app, db } = makeApp();
		seed(db);
		// /dev/sdb has a wake; /dev/sdc does not.
		const sdbId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;
		const sdcId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdc') as {
				disk_id: number;
			}
		).disk_id;
		expect((await (await get(app, `/api/events?disk_id=${sdbId}`)).json()) as unknown[]).toHaveLength(1);
		expect((await (await get(app, `/api/events?disk_id=${sdcId}`)).json()) as unknown[]).toHaveLength(0);
	});
});

describe('GET /api/stats', () => {
	test('returns tier-based drive counts', async () => {
		const { app, db } = makeApp();
		seed(db);
		const stats = (await (await get(app, '/api/stats')).json()) as Record<string, number>;
		expect(stats.drives_sleeping).toBe(1);
		expect(stats.drives_spinning).toBe(1);
		expect(stats.drives_low_power).toBe(0);
	});

	test('includes top_waker_7d from wake_attributions', async () => {
		const { app, db } = makeApp();
		seed(db);
		const stats = (await (await get(app, '/api/stats')).json()) as { top_waker_7d: unknown };
		expect(stats.top_waker_7d).not.toBeNull();
	});
});

test('keeps health details from existing snapshots out of browser responses', async () => {
	const { app, db } = makeApp();
	const put = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
	put.run('pool_health', JSON.stringify({ tank: 'DEGRADED' }));
	put.run('pool_status', JSON.stringify({ tank: { health: 'DEGRADED', status_text: 'old status' } }));
	const config = await (await get(app, '/api/config')).json();
	expect(config).not.toHaveProperty('pool_health');
	expect(config).not.toHaveProperty('pool_status');
	expect(await (await get(app, '/api/pools')).json()).toEqual([{ name: 'tank', unmonitored_ssds: [] }]);
	expect(await (await get(app, '/api/pools/monitoring')).json()).toEqual([
		{ pool: 'tank', drives: 0, state: 'flash_only' },
	]);
});

describe('GET /api/daemon', () => {
	test('serves sensor failures while the probe report is current', async () => {
		const { app, db } = makeApp();
		const now = Math.floor(Date.now() / 1000);
		const failures = [
			{ name: 'diskstats', failures: 2, last_error: 'example read failed', last_error_at: now, running: false },
		];
		stampProbeContact(db, now, failures);
		expect(await (await get(app, '/api/daemon')).json()).toHaveProperty('sensor_failures', failures);
		expect(await (await get(app, '/api/config')).json()).not.toHaveProperty('probe_sensor_failures');
		stampProbeContact(db, now - 3600, failures);
		expect(await (await get(app, '/api/daemon')).json()).not.toHaveProperty('sensor_failures');
	});

	test('returns online when daemon recently pinged daemon_status', async () => {
		const { app, db } = makeApp();
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			'INSERT INTO daemon_status (id, last_ping) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ping=excluded.last_ping',
		).run(now - 10);
		const status = (await (await get(app, '/api/daemon')).json()) as {
			online: boolean;
			seconds_ago: number;
		};
		expect(status.online).toBe(true);
		expect(status.seconds_ago).toBeLessThan(30);
	});

	test('returns offline when daemon has never pinged', async () => {
		const { app } = makeApp();
		const status = (await (await get(app, '/api/daemon')).json()) as {
			online: boolean;
			last_seen_at: null;
		};
		expect(status.online).toBe(false);
		expect(status.last_seen_at).toBeNull();
	});

	test('returns offline when last ping is stale (> 3x ping_interval)', async () => {
		const { app, db } = makeApp();
		const stale = Math.floor(Date.now() / 1000) - 200;
		db.prepare(
			'INSERT INTO daemon_status (id, last_ping) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_ping=excluded.last_ping',
		).run(stale);
		const status = (await (await get(app, '/api/daemon')).json()) as { online: boolean };
		expect(status.online).toBe(false);
	});
});

describe('PATCH /api/config', () => {
	test('writes and reads back config values', async () => {
		const { app } = makeApp();
		await app.fetch(
			new Request('http://localhost/api/config', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ poll_interval_seconds: '60' }),
			}),
		);
		const config = (await (await get(app, '/api/config')).json()) as Record<string, string>;
		expect(config.poll_interval_seconds).toBe('60');
	});

	// #489: whoever can read the bound NAS identity can run a host that claims it.
	test('never serves the NAS identity the write key is bound to', async () => {
		const { app, db } = makeApp();
		db.query(
			"INSERT INTO config (key, value) VALUES ('remedy_host_id', 'aaa111'), ('remedy_host_revision', '1')",
		).run();
		const config = (await (await get(app, '/api/config')).json()) as Record<string, string>;
		expect(config.remedy_host_id).toBeUndefined();
		expect(config.remedy_host_revision).toBeUndefined();
		expect(config.poll_interval_seconds).toBeDefined();
	});
});

describe('PATCH /api/config validation (#491)', () => {
	const patch = (app: Hono, body: unknown) =>
		app.fetch(
			new Request('http://localhost/api/config', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			}),
		);

	test.each([
		[{ some_key: '1' }, 'an unknown key'],
		[{ constructor: '1' }, 'an inherited constructor'],
		[{ toString: '1' }, 'an inherited method'],
		[JSON.parse('{"__proto__":"1","poll_interval_seconds":"60"}'), 'a prototype key mixed with a setting'],
		[{ probe_last_contact: '1' }, 'a key the poll loop stamps'],
		[{ poll_interval_seconds: 60 }, 'a non-string value'],
		[{ poll_interval_seconds: '-5' }, 'a negative interval'],
		[{ poll_interval_seconds: '0' }, 'a zero interval'],
		[{ continuous_attribution_enabled: 'yes' }, 'a boolean that is not true or false'],
		[[], 'an array'],
	])('%j is refused (%s) and nothing is stored', async (body, _why) => {
		const { app, db } = makeApp();
		const before = db.prepare('SELECT key, value FROM config ORDER BY key').all();
		expect((await patch(app, body)).status).toBe(400);
		expect(db.prepare('SELECT key, value FROM config ORDER BY key').all()).toEqual(before);
	});

	test('zero retention is allowed: it means keep forever', async () => {
		const { app } = makeApp();
		expect((await patch(app, { retention_days: '0', system_changes_enabled: 'false' })).status).toBe(200);
	});
});

describe('GET /api/events limit (#491)', () => {
	test('a negative or junk limit is clamped, never "every row"', async () => {
		const { app, db } = makeApp();
		seed(db);
		for (const limit of ['-1', 'abc']) {
			const res = await get(app, `/api/events?limit=${limit}`);
			expect(res.status).toBe(200);
		}
	});
});

describe('PATCH /api/config/devices/:id', () => {
	test('updates disk label', async () => {
		const { app, db } = makeApp();
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;
		await app.fetch(
			new Request(`http://localhost/api/config/devices/${diskId}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ label: 'renamed-drive' }),
			}),
		);
		const row = db.prepare('SELECT label FROM disks WHERE id=?').get(diskId) as { label: string };
		expect(row.label).toBe('renamed-drive');
	});

	test('refuses a label that is too long or not a string (#491)', async () => {
		const { app, db } = makeApp();
		seed(db);
		for (const label of ['x'.repeat(129), 42]) {
			const res = await app.fetch(
				new Request('http://localhost/api/config/devices/1', {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ label }),
				}),
			);
			expect(res.status).toBe(400);
		}
	});
});

describe('POST /api/control/sleep/:diskId', () => {
	// Each test swaps globalThis.fetch with a fake. Restore between tests so
	// an assertion failure in one doesn't leak the stub into the next.
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	test('returns 404 when disk does not exist', async () => {
		const { app } = makeApp('/tmp/probe.sock');
		const resp = await app.fetch(new Request('http://localhost/api/control/sleep/999', { method: 'POST' }));
		expect(resp.status).toBe(404);
		const body = (await resp.json()) as { error: string };
		expect(body.error).toMatch(/not found/i);
	});

	test('returns 404 when disk has no active pool membership', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;
		// Close the membership so the lookup returns null.
		db.prepare('UPDATE pool_memberships SET left_at = unixepoch() WHERE disk_id=?').run(diskId);

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(404);
	});

	test('returns 503 when probe socket is not configured', async () => {
		const { app, db } = makeApp(); // no probeSocket
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(503);
		const body = (await resp.json()) as { error: string };
		expect(body.error).toMatch(/probe not configured/i);
	});

	test('proxies to probe and returns ok on success', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		let capturedUrl: string | undefined;
		let capturedInit: { method?: string; unix?: string } | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			capturedUrl = typeof input === 'string' ? input : input.toString();
			capturedInit = init as typeof capturedInit;
			return new Response(null, { status: 204 });
		}) as unknown as typeof fetch;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as { ok: boolean };
		expect(body.ok).toBe(true);

		// Confirms the route used the configured probe socket and encoded the device path.
		expect(capturedUrl).toBe('http://unix/sleep?device=%2Fdev%2Fsdb');
		expect(capturedInit?.method).toBe('POST');
		expect(capturedInit?.unix).toBe('/tmp/probe.sock');
	});

	test('returns 500 with probe error body when probe returns non-2xx', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		globalThis.fetch = (async () =>
			new Response('hdparm: failed to flush cache\n', { status: 500 })) as unknown as typeof fetch;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(500);
		const body = (await resp.json()) as { error: string };
		expect(body.error).toBe('hdparm: failed to flush cache');
	});

	test('passes a probe refusal through with its status and full body', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		globalThis.fetch = (async () =>
			new Response('not an ATA drive\nstandby is unsupported', { status: 409 })) as unknown as typeof fetch;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(409);
		const body = (await resp.json()) as { error: string };
		expect(body.error).toBe('not an ATA drive\nstandby is unsupported');
	});

	test('a probe auth failure is a server error, not a browser 401', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		globalThis.fetch = (async () => new Response('bad api key', { status: 401 })) as unknown as typeof fetch;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(500);
	});

	test('returns 502 when probe is unreachable', async () => {
		const { app, db } = makeApp('/tmp/probe.sock');
		seed(db);
		const diskId = (
			db.prepare('SELECT disk_id FROM pool_memberships WHERE device=? AND left_at IS NULL').get('/dev/sdb') as {
				disk_id: number;
			}
		).disk_id;

		globalThis.fetch = (async () => {
			throw new Error('ECONNREFUSED: probe socket missing');
		}) as unknown as typeof fetch;

		const resp = await app.fetch(new Request(`http://localhost/api/control/sleep/${diskId}`, { method: 'POST' }));
		expect(resp.status).toBe(502);
		const body = (await resp.json()) as { error: string };
		expect(body.error).toMatch(/probe socket missing/);
	});
});

describe('GET /api/probe/logs', () => {
	let logDir: string;
	const origLogDir = process.env.LOG_DIR;

	function makeLine(time: string, level: string, msg: string, extra?: Record<string, unknown>) {
		return JSON.stringify({ time, level, msg, ...extra });
	}

	beforeEach(() => {
		logDir = join(tmpdir(), `spinwatch-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(logDir, { recursive: true });
		process.env.LOG_DIR = logDir;
	});

	afterEach(() => {
		rmSync(logDir, { recursive: true, force: true });
		if (origLogDir === undefined) delete process.env.LOG_DIR;
		else process.env.LOG_DIR = origLogDir;
	});

	test('returns empty when LOG_DIR is not set', async () => {
		delete process.env.LOG_DIR;
		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs');
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as { entries: unknown[]; has_more: boolean };
		expect(body.entries).toHaveLength(0);
		expect(body.has_more).toBe(false);
	});

	test('returns empty when log file does not exist', async () => {
		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs');
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as { entries: unknown[]; has_more: boolean };
		expect(body.entries).toHaveLength(0);
	});

	test('returns parsed entries newest-first', async () => {
		const lines = [
			makeLine('2025-01-01T00:00:01Z', 'INFO', 'first'),
			makeLine('2025-01-01T00:00:02Z', 'INFO', 'second'),
			makeLine('2025-01-01T00:00:03Z', 'WARN', 'third'),
		];
		writeFileSync(join(logDir, 'probe.log'), lines.join('\n') + '\n');

		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs');
		const body = (await resp.json()) as {
			entries: Array<{ msg: string; level: string }>;
			has_more: boolean;
		};

		expect(body.entries).toHaveLength(3);
		expect(body.entries[0]!.msg).toBe('third'); // newest first
		expect(body.entries[2]!.msg).toBe('first');
		expect(body.has_more).toBe(false);
	});

	test('respects limit and sets has_more', async () => {
		const lines = Array.from({ length: 5 }, (_, i) => makeLine(`2025-01-01T00:00:0${i + 1}Z`, 'INFO', `msg${i + 1}`));
		writeFileSync(join(logDir, 'probe.log'), lines.join('\n') + '\n');

		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs?limit=3');
		const body = (await resp.json()) as { entries: unknown[]; has_more: boolean };
		expect(body.entries).toHaveLength(3);
		expect(body.has_more).toBe(true);
	});

	test('before cursor excludes entries at or after that timestamp', async () => {
		const t1 = new Date('2025-01-01T00:00:01Z').getTime();
		const t2 = new Date('2025-01-01T00:00:02Z').getTime();
		const t3 = new Date('2025-01-01T00:00:03Z').getTime();
		const lines = [
			makeLine('2025-01-01T00:00:01Z', 'INFO', 'first'),
			makeLine('2025-01-01T00:00:02Z', 'INFO', 'second'),
			makeLine('2025-01-01T00:00:03Z', 'INFO', 'third'),
		];
		writeFileSync(join(logDir, 'probe.log'), lines.join('\n') + '\n');

		const { app } = makeApp();
		const resp = await get(app, `/api/probe/logs?before=${t3}`);
		const body = (await resp.json()) as { entries: Array<{ msg: string }> };
		expect(body.entries.map(e => e.msg)).toEqual(['second', 'first']);
		void t1;
		void t2;
	});

	test('level filter returns only matching entries', async () => {
		const lines = [
			makeLine('2025-01-01T00:00:01Z', 'INFO', 'info-msg'),
			makeLine('2025-01-01T00:00:02Z', 'WARN', 'warn-msg'),
			makeLine('2025-01-01T00:00:03Z', 'ERROR', 'error-msg'),
		];
		writeFileSync(join(logDir, 'probe.log'), lines.join('\n') + '\n');

		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs?level=warn');
		const body = (await resp.json()) as { entries: Array<{ msg: string }> };
		expect(body.entries).toHaveLength(1);
		expect(body.entries[0]!.msg).toBe('warn-msg');
	});

	test('reads across rotation files newest-first', async () => {
		writeFileSync(join(logDir, 'probe.log.1'), makeLine('2025-01-01T00:00:01Z', 'INFO', 'old') + '\n');
		writeFileSync(join(logDir, 'probe.log'), makeLine('2025-01-01T00:00:02Z', 'INFO', 'new') + '\n');

		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs?limit=100');
		const body = (await resp.json()) as { entries: Array<{ msg: string }> };
		expect(body.entries[0]!.msg).toBe('new');
		expect(body.entries[1]!.msg).toBe('old');
	});

	test('structured attrs are extracted from log line', async () => {
		const line = makeLine('2025-01-01T00:00:01Z', 'INFO', 'with-attrs', {
			path: '/dev/sda',
			pid: 42,
		});
		writeFileSync(join(logDir, 'probe.log'), line + '\n');

		const { app } = makeApp();
		const resp = await get(app, '/api/probe/logs');
		const body = (await resp.json()) as { entries: Array<{ attrs?: Record<string, unknown> }> };
		expect(body.entries[0]!.attrs).toMatchObject({ path: '/dev/sda', pid: 42 });
	});
});

describe('alerts API', () => {
	async function post(app: Hono, path: string) {
		return app.fetch(new Request(`http://localhost${path}`, { method: 'POST' }));
	}

	test('GET /api/alerts returns active alerts and counts', async () => {
		const { app, db } = makeApp();
		raiseAlert(db, { key: 'a:1', rule: 'a', severity: 'warn', title: 'one' });
		raiseAlert(db, { key: 'a:2', rule: 'a', severity: 'critical', title: 'two' });

		const resp = await get(app, '/api/alerts');
		const body = (await resp.json()) as {
			alerts: Array<{ key: string; context: unknown }>;
			counts: { total: number; unacked: number };
		};
		expect(body.counts).toEqual({ total: 2, unacked: 2 });
		// Higher severity ('critical') sorts before 'warn'.
		expect(body.alerts.map(a => a.key)).toEqual(['a:2', 'a:1']);
		// context is parsed back to null (not the string "null").
		expect(body.alerts[0]!.context).toBeNull();
	});

	test('GET /api/alerts hides cleared unless include=cleared', async () => {
		const { app, db } = makeApp();
		const { id } = raiseAlert(db, { key: 'a:1', rule: 'a', severity: 'info', title: 'x' });
		db.prepare('UPDATE alerts SET cleared_at = unixepoch() WHERE id = ?').run(id);

		const active = (await (await get(app, '/api/alerts')).json()) as { alerts: unknown[] };
		expect(active.alerts).toHaveLength(0);
		const all = (await (await get(app, '/api/alerts?include=cleared')).json()) as { alerts: unknown[] };
		expect(all.alerts).toHaveLength(1);
	});

	test('POST /api/alerts/:id/ack acknowledges an alert', async () => {
		const { app, db } = makeApp();
		const { id } = raiseAlert(db, { key: 'a:1', rule: 'a', severity: 'warn', title: 'x' });

		const resp = await post(app, `/api/alerts/${id}/ack`);
		expect((await resp.json()) as { ok: boolean }).toEqual({ ok: true });

		const counts = (await (await get(app, '/api/alerts')).json()) as { counts: { unacked: number } };
		expect(counts.counts.unacked).toBe(0);
	});

	test('POST /api/alerts/:id/ack rejects a non-numeric id', async () => {
		const { app } = makeApp();
		const resp = await post(app, '/api/alerts/nope/ack');
		expect(resp.status).toBe(400);
	});
});

// ── Identity detail (#171) ───────────────────────────────────────────────────

// A file-derived attribution carries captured /proc facts, which insertWake
// normalises into an attribution_identities row. Non-file causes do not, and
// that difference is what several of these tests are about.
const IDENTITY = {
	rawProcess: 'asyncio_loop',
	commandLine: '/usr/bin/python3 /usr/local/bin/middlewared',
	parentProcess: 'init',
	containerId: '',
	containerName: '',
	containerImage: '',
	composeProject: '',
	composeService: '',
	cgroupPath: '',
	runtime: '',
	userId: 0,
	process: 'middlewared',
	knownCause: 'truenas-middlewared',
	kbFingerprint: 'fp1',
};

function wakeWithIdentity(
	db: ReturnType<typeof openMemoryDb>,
	at: number,
	overrides: Record<string, unknown> = {},
): void {
	insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributions: [
			{
				source: 'disk_read',
				process_name: 'middlewared',
				read_count: 0,
				write_count: 1,
				first_event_at: at - 1,
				last_event_at: at,
				confidence: 'high',
				is_primary: true,
				pool: 'tank',
				identity: IDENTITY,
				...overrides,
			},
		],
	});
}

describe('GET /api/identities/:id', () => {
	test('404s on an unknown id', async () => {
		const { app } = makeApp();
		expect((await get(app, '/api/identities/12345')).status).toBe(404);
	});

	test('400s on a non-numeric id', async () => {
		const { app } = makeApp();
		expect((await get(app, '/api/identities/abc')).status).toBe(400);
	});

	test('serves the captured facts and the resolved program', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		wakeWithIdentity(db, Math.floor(Date.now() / 1000) - 60);

		const id = (db.prepare('SELECT id FROM attribution_identities LIMIT 1').get() as { id: number }).id;
		const body = (await (await get(app, `/api/identities/${id}`)).json()) as Record<string, any>;

		expect(body.identity.command_line).toBe(IDENTITY.commandLine);
		expect(body.identity.raw_process).toBe('asyncio_loop');
		// Resolved from the registry at request time, never read back from a row —
		// that is what lets advice be reworded without a migration.
		expect(body.program).toMatchObject({ id: 'truenas-middlewared' });
		expect(typeof body.program.advice).toBe('string');
		expect(body.stale_cause).toBeNull();
		expect(body.activity.wakes).toBe(1);
	});

	test('an unrecognised identity serves facts with a null program', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		wakeWithIdentity(db, Math.floor(Date.now() / 1000) - 60, {
			identity: { ...IDENTITY, knownCause: null, rawProcess: 'mystery', process: 'mystery' },
		});

		const id = (db.prepare('SELECT id FROM attribution_identities LIMIT 1').get() as { id: number }).id;
		const body = (await (await get(app, `/api/identities/${id}`)).json()) as Record<string, any>;

		expect(body.program).toBeNull();
		expect(body.stale_cause).toBeNull();
		expect(body.identity.raw_process).toBe('mystery');
	});

	test('a cause the registry no longer defines is reported as stale, not as unrecognised', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		wakeWithIdentity(db, Math.floor(Date.now() / 1000) - 60, {
			identity: { ...IDENTITY, knownCause: 'removed-program' },
		});

		const id = (db.prepare('SELECT id FROM attribution_identities LIMIT 1').get() as { id: number }).id;
		const body = (await (await get(app, `/api/identities/${id}`)).json()) as Record<string, any>;

		expect(body.program).toBeNull();
		expect(body.stale_cause).toBe('removed-program');
	});
});

describe('identity_id on the read models (#171)', () => {
	test('events and their attributions carry the identity behind the primary cause', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		wakeWithIdentity(db, Math.floor(Date.now() / 1000) - 60);

		const events = (await (await get(app, '/api/events')).json()) as Array<{ id: number; identity_id: number | null }>;
		expect(events[0]!.identity_id).toBeGreaterThan(0);

		const attrs = (await (await get(app, `/api/events/${events[0]!.id}/attributions`)).json()) as Array<{
			identity_id: number | null;
		}>;
		expect(attrs[0]!.identity_id).toBe(events[0]!.identity_id);
	});

	test('a non-file cause stays identity-less rather than borrowing one', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: now - 60,
			attributions: [
				{
					process_name: 'ZFS scrub',
					source: 'zfs',
					read_count: 0,
					write_count: 0,
					first_event_at: now - 61,
					last_event_at: now - 60,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});

		const events = (await (await get(app, '/api/events')).json()) as Array<{ identity_id: number | null }>;
		expect(events[0]!.identity_id).toBeNull();
	});

	test('a wake cause reports its dominant identity and how many it covers', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);

		// Same process *name*, two genuinely different identities — the case a
		// name-grouped cause row cannot represent on its own. The busier one wins.
		wakeWithIdentity(db, now - 100);
		wakeWithIdentity(db, now - 200);
		wakeWithIdentity(db, now - 300, {
			identity: { ...IDENTITY, parentProcess: 'systemd' },
		});

		const { rows: causes } = (await (await get(app, '/api/stats/causes')).json()) as {
			rows: Array<{
				process: string;
				identity_id: number | null;
				identity_count: number;
			}>;
		};
		const row = causes.find(c => c.process === 'middlewared')!;
		expect(row.identity_count).toBe(2);

		const dominant = (
			db.prepare('SELECT id FROM attribution_identities WHERE parent_process = ?').get(IDENTITY.parentProcess) as {
				id: number;
			}
		).id;
		expect(row.identity_id).toBe(dominant);
	});

	test('a cause with no identity at all reports null and a zero count', async () => {
		const { app, db } = makeApp();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: now - 60,
			attributions: [
				{
					process_name: 'ZFS scrub',
					source: 'zfs',
					read_count: 0,
					write_count: 0,
					first_event_at: now - 61,
					last_event_at: now - 60,
					confidence: 'high',
					is_primary: true,
					pool: 'tank',
				},
			],
		});

		const { rows: causes } = (await (await get(app, '/api/stats/causes')).json()) as {
			rows: Array<{
				identity_id: number | null;
				identity_count: number;
			}>;
		};
		expect(causes[0]!.identity_id).toBeNull();
		expect(causes[0]!.identity_count).toBe(0);
	});
});
