import { matchSpec } from '@spinwatch/hdddb';
import { getDaemonStatus } from '../db/queries/daemon';
import { upsertConfig } from '../db/queries/config';
import { saveNotificationTarget } from '../db/queries/notifications';
import { AlertNotifier } from '../notifications';
import { describe, test, expect, setSystemTime } from 'bun:test';
import { getConfig, openMemoryDb, registerDisk, insertState } from '../db';
import { listAlerts } from '../db/queries/alerts';
import { poolsWithZvols } from '../db/queries/pools';
import { recordPowerPoll } from '../db/queries/powerPolls';
import { EventStream } from '../stream';
import { runAlertRules } from './alerts/engine';
import { reportedPools } from './alerts/monitoredPools';
import { poolHealthRule } from './alerts/rules/poolHealth';
import { startPoller, type PollerHandle } from './loop';
import { ProbeHttpError } from './probe-client';
import type { PoolHealth, ProbeClient, ZfsActivity } from './probe-client';
import type { Logger } from '../log';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

// Minimal structural ProbeClient: enough for the loop to reach `started`.
function fakeProbe(): ProbeClient {
	return {
		describe: () => 'fake',
		drives: async () => [],
		// /health is a bare 200 with no body (#88).
		health: async () => {},
		info: async () => ({
			monitored_devices: [],
		}),
		sleep: async () => {},
	} as unknown as ProbeClient;
}

describe('poller coverage sessions', () => {
	test('opens a coverage session on start and ends it on stop', async () => {
		const db = openMemoryDb();
		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent });
		await handle.started;

		const open = db.prepare('SELECT id, ended_at FROM daemon_sessions').all() as {
			id: number;
			ended_at: number | null;
		}[];
		expect(open).toHaveLength(1);
		expect(open[0]!.ended_at).toBeNull();

		await handle.stop();
		const ended = db.prepare('SELECT ended_at FROM daemon_sessions WHERE id=?').get(open[0]!.id) as {
			ended_at: number | null;
		};
		expect(ended.ended_at).not.toBeNull();
	});
});

test('a failed pool status read preserves health, alert detail and maintenance until a valid read', async () => {
	const db = openMemoryDb();
	const probe = fakeProbe();
	const leaf = { device: '/dev/sda1', state: 'FAULTED', read: 3, write: 0, cksum: 0 };
	const degraded = {
		name: 'tank',
		health: 'DEGRADED',
		status_text: 'A device is faulted.',
		errors_text: 'No known data errors',
		vdevs: [leaf],
		has_zvols: true,
	};
	let listed: PoolHealth[] = [degraded];
	let state = 'ACTIVE';
	let activity: ZfsActivity[] = [];
	probe.pools = async () => listed;
	probe.drives = async () => [{ device: '/dev/sda', pool: 'tank', model: 'WD', serial: 'FIXTURE-A', state }];
	probe.zfsActivity = async (_at, _window, pool) => (pool === 'tank' ? activity : []);

	const spans = () => db.prepare('SELECT kind, ended_at FROM maintenance_spans ORDER BY kind').all();
	const vdevState = () => db.prepare('SELECT vdev_state, vdev_read FROM disks').get();
	const alerts = () => listAlerts(db).filter(alert => alert.rule === poolHealthRule.id);
	const evaluate = () => runAlertRules(db, { rules: [poolHealthRule], clearDwellSeconds: 0 });
	const waitFor = async (condition: () => boolean) => {
		const deadline = performance.now() + 2_000;
		while (!condition() && performance.now() < deadline) await Bun.sleep(5);
		expect(condition()).toBe(true);
	};
	const at = new Date().toISOString();
	const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.02 });
	try {
		await handle.started;
		activity = [{ pool: 'tank', kind: 'resilver', at }];
		await waitFor(() => spans().length === 1);
		evaluate();
		expect(alerts()).toHaveLength(1);
		const alert = alerts()[0]!;
		expect(alert.detail).toContain('A resilver has been running');
		const before = getConfig(db);

		listed = [
			{ name: 'tank', health: 'UNKNOWN', unreadable: true, vdevs: [] },
			{ name: 'pool2', health: 'UNKNOWN', unreadable: true, vdevs: [] },
		];
		activity = [];
		state = 'STANDBY_Z';
		await waitFor(() => db.query("SELECT 1 FROM disk_states WHERE raw_state = 'STANDBY_Z'").get() !== null);
		const failed = getConfig(db);
		expect(failed.pool_health).toBe(before.pool_health);
		expect(failed.pool_status).toBe(before.pool_status);
		expect(vdevState()).toEqual({ vdev_state: 'FAULTED', vdev_read: 3 });
		expect(spans()).toEqual([{ kind: 'resilver', ended_at: null }]);
		expect(poolsWithZvols(db)).toEqual(new Set(['tank']));
		expect(evaluate()).toEqual({ raised: 0, cleared: 0 });
		expect(alerts()[0]).toMatchObject({ id: alert.id, detail: alert.detail });

		activity = [{ pool: 'tank', kind: 'scrub', at }];
		await waitFor(() => spans().length === 2);
		expect(spans()).toEqual([
			{ kind: 'resilver', ended_at: null },
			{ kind: 'scrub', ended_at: null },
		]);

		listed = [{ name: 'tank', health: 'ONLINE', vdevs: [{ ...leaf, state: 'ONLINE', read: 0 }], has_zvols: false }];
		activity = [];
		await waitFor(() => getConfig(db).pool_health === '{"tank":"ONLINE"}');
		expect(vdevState()).toEqual({ vdev_state: 'ONLINE', vdev_read: 0 });
		const lastSeen = Math.floor(Date.parse(at) / 1000);
		expect(spans()).toEqual([
			{ kind: 'resilver', ended_at: lastSeen },
			{ kind: 'scrub', ended_at: lastSeen },
		]);
		expect(poolsWithZvols(db)).toEqual(new Set());
		evaluate();
		expect(alerts()).toEqual([]);

		listed = [degraded];
		await waitFor(() => alerts().length === 1);
		listed = [];
		await waitFor(() => getConfig(db).pool_status === '{}');
		expect(getConfig(db).pool_health).toBe('{}');
		expect(poolsWithZvols(db)).toEqual(new Set());
		evaluate();
		expect(alerts()).toEqual([]);
	} finally {
		await handle.stop();
	}
});

describe('poller topology safety', () => {
	// A probe whose single device reports whatever serial the test currently has
	// set — letting the test flip it after startup to simulate a drive hot-swapped
	// into the same /dev/sda path while the loop runs.
	function swappingProbe(serial: { current: string }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [
				{
					device: '/dev/sda',
					pool: 'tank',
					model: 'WD',
					state: 'ACTIVE',
					serial: serial.current,
				},
			],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
			}),
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	test('records each ZFS leaf against its new path owner after restarting', async () => {
		const db = openMemoryDb();
		const former = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'FIXTURE-A' });
		const occupant = registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'FIXTURE-B' });
		const probe = swappingProbe({ current: 'FIXTURE-B' });
		const drives = await probe.drives();
		probe.drives = async () => [...drives, { ...drives[0]!, device: '/dev/sdb', serial: 'FIXTURE-A' }];
		probe.pools = async () => [
			{
				name: 'tank',
				health: 'DEGRADED',
				vdevs: [
					{ device: '/dev/sda1', state: 'FAULTED', read: 3, write: 0, cksum: 0 },
					{ device: '/dev/sdb1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
				],
			},
		];
		probe.zfsActivity = async () => [];

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent });
		try {
			await handle.started;
			expect(db.prepare('SELECT id, vdev_state FROM disks ORDER BY id').all()).toEqual([
				{ id: former, vdev_state: 'ONLINE' },
				{ id: occupant, vdev_state: 'FAULTED' },
			]);
			expect(db.prepare("SELECT disk_id FROM vdev_state_history WHERE state = 'FAULTED'").all()).toEqual([
				{ disk_id: occupant },
			]);
		} finally {
			await handle.stop();
		}
	});

	test('abandons the pool and stops writing when a drive identity changes mid-session', async () => {
		const db = openMemoryDb();
		const errors: { msg: string; fields?: Record<string, unknown> }[] = [];
		const log = {
			debug() {},
			info() {},
			warn() {},
			error: (msg: string, fields?: Record<string, unknown>) => {
				errors.push({ msg, fields });
			},
		};

		const notified: string[] = [];
		saveNotificationTarget(db, { url: 'https://ntfy.example/demo' });
		const serial = { current: 'SERIAL_A' };
		// 1s poll so the second (swapped) tick lands within the test window.
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: swappingProbe(serial),
			log,
			notifier: new AlertNotifier(db, log, async (_url, { title }) => void notified.push(title)),
			intervalOverrideSeconds: 1,
		});
		await handle.started; // first tick: SERIAL_A registered normally

		// After the baseline tick: one disk, one open membership.
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
		expect((db.prepare('SELECT serial FROM disks').get() as { serial: string }).serial).toBe('SERIAL_A');

		serial.current = 'SERIAL_B'; // drive swapped under /dev/sda
		await new Promise(r => setTimeout(r, 1_300)); // let the swapped tick fire
		await handle.stop();

		// The swapped drive must NOT have been registered: still exactly one disk,
		// one open membership for the path, and no states attributed to a phantom.
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
		expect(
			(
				db
					.prepare('SELECT COUNT(*) AS n FROM pool_memberships WHERE device = ? AND left_at IS NULL')
					.get('/dev/sda') as { n: number }
			).n,
		).toBe(1);

		// The condition was logged at error level for the affected pool.
		expect(errors.some(e => e.fields?.pool === 'tank')).toBe(true);
		expect(notified).toEqual(['Pool monitoring stopped: tank']);
	});
});

describe('poller per-pool wake grouping (#23)', () => {
	// Two drives in one pool that report the same power state, flipped together to
	// simulate both members of a pool spinning up in a single poll tick.
	function poolProbe(state: { current: string }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [
				{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S-A' },
				{ device: '/dev/sdb', pool: 'tank', model: 'WD', state: state.current, serial: 'S-B' },
			],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
			}),
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	test('two drives waking together in one tick form a single event with both members', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY_Z' }; // both asleep at first observation (no wake)
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: poolProbe(state),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;

		state.current = 'ACTIVE'; // both spin up in the same tick → one pool wake
		await new Promise(r => setTimeout(r, 1_300));
		await handle.stop();

		const wakes = db.prepare('SELECT id, pool FROM wake_events').all() as {
			id: number;
			pool: string;
		}[];
		expect(wakes).toHaveLength(1);
		expect(wakes[0]!.pool).toBe('tank');
		const members = db.prepare('SELECT disk_id FROM wake_event_disks WHERE wake_event_id=?').all(wakes[0]!.id);
		expect(members).toHaveLength(2);
	});
});

describe('poller follower wakes', () => {
	function splitProbe(a: { current: string }, b: { current: string }, model = 'WD'): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [
				{ device: '/dev/sda', pool: 'tank', model, state: a.current, serial: 'S-A' },
				{ device: '/dev/sdb', pool: 'tank', model, state: b.current, serial: 'S-B' },
			],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function run(a: { current: string }, b: { current: string }, steps: (() => void)[], model = 'WD') {
		const db = openMemoryDb();
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: splitProbe(a, b, model),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;
		for (const step of steps) {
			step();
			await new Promise(r => setTimeout(r, 1_100));
		}
		await handle.stop();
		return db;
	}

	test("a drive waking a tick behind its awake peer joins the peer's wake", async () => {
		const a = { current: 'STANDBY_Z' };
		const b = { current: 'STANDBY_Z' };
		const db = await run(a, b, [() => (a.current = 'ACTIVE'), () => (b.current = 'ACTIVE')]);

		const wakes = db.prepare('SELECT id FROM wake_events').all() as { id: number }[];
		expect(wakes).toHaveLength(1);
		const members = db.prepare('SELECT disk_id FROM wake_event_disks WHERE wake_event_id=?').all(wakes[0]!.id);
		expect(members).toHaveLength(2);
	});

	test.each([
		{
			name: 'joins a leader whose model-specific low-power state looks asleep generically',
			leader: 'STANDBY',
			expectedWakes: 1,
		},
		{
			name: 'does not join a leader whose model-specific sleep state looks awake generically',
			leader: 'IDLE_C',
			expectedWakes: 2,
		},
	])('$name', async ({ leader, expectedWakes }) => {
		const model = 'ST16000NM001G-2KK103';
		const spec = matchSpec(model);
		const original = spec.states;
		spec.states = { ...original, STANDBY: { tier: 'low_power' }, IDLE_C: { tier: 'sleep' } };
		try {
			const a = { current: 'STANDBY_Z' };
			const b = { current: 'STANDBY_Z' };
			const db = await run(
				a,
				b,
				[
					() => (a.current = 'ACTIVE'),
					() => {
						a.current = leader;
						b.current = 'ACTIVE';
					},
				],
				model,
			);
			const wakes = db.prepare('SELECT id FROM wake_events ORDER BY id').all() as { id: number }[];
			expect(wakes).toHaveLength(expectedWakes);
			const members = wakes.map(
				w =>
					(db.prepare('SELECT COUNT(*) AS n FROM wake_event_disks WHERE wake_event_id = ?').get(w.id) as { n: number })
						.n,
			);
			expect(members).toEqual(expectedWakes === 1 ? [2] : [1, 1]);
		} finally {
			spec.states = original;
		}
	});

	test('a drive waking beside a peer that never slept is a wake of its own', async () => {
		const a = { current: 'ACTIVE' };
		const b = { current: 'STANDBY_Z' };
		const db = await run(a, b, [() => (b.current = 'ACTIVE')]);

		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(1);
		expect(db.prepare('SELECT * FROM wake_event_disks').all()).toHaveLength(1);
	});
});

describe('poller drives with no power reading (#204, #356)', () => {
	type D = { device: string; pool: string; model: string; serial: string; state: string; transport?: string };

	async function run(drive: D, states: string[]) {
		const db = openMemoryDb();
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: {
				describe: () => 'fake',
				drives: async () => [drive],
				health: async () => {},
				info: async () => ({ monitored_devices: [] }),
				sleep: async () => {},
			} as unknown as ProbeClient,
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;
		for (const s of states) {
			drive.state = s;
			await new Promise(r => setTimeout(r, 1_100));
		}
		await handle.stop();
		return db;
	}

	const sas = (state: string): D => ({
		device: '/dev/sdc',
		pool: 'tank',
		model: 'SEAGATE ST4000NM0023',
		serial: 'SERIAL123',
		state,
		transport: 'scsi',
	});

	const rows = (db: ReturnType<typeof openMemoryDb>) =>
		db.prepare('SELECT raw_state, tier FROM disk_states ORDER BY id').all() as { raw_state: string; tier: string }[];

	test('STANDBY → UNSUPPORTED is not a wake, and is recorded as unsupported', async () => {
		const db = await run(sas('STANDBY'), ['UNSUPPORTED']);
		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(0);
		expect(rows(db).at(-1)).toEqual({ raw_state: 'UNSUPPORTED', tier: 'unsupported' });
	});

	test('UNSUPPORTED → ACTIVE is not a wake', async () => {
		const db = await run(sas('UNSUPPORTED'), ['ACTIVE']);
		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(0);
		expect(rows(db).map(r => r.tier)).toEqual(['unsupported', 'spinning']);
	});

	test('STANDBY → UNREADABLE is not a wake, and keeps its own state rather than UNKNOWN', async () => {
		const drive = { device: '/dev/sda', pool: 'tank', model: 'WD', serial: 'S-A', state: 'STANDBY' };
		const db = await run(drive, ['UNREADABLE']);
		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(0);
		expect(rows(db).at(-1)).toEqual({ raw_state: 'UNREADABLE', tier: 'unreadable' });
	});

	test('STANDBY → UNKNOWN is not a wake, and is tiered unreadable (#396)', async () => {
		const drive = { device: '/dev/sda', pool: 'tank', model: 'WD', serial: 'S-A', state: 'STANDBY' };
		const db = await run(drive, ['something smartctl never said']);
		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(0);
		expect(rows(db).at(-1)).toEqual({ raw_state: 'UNKNOWN', tier: 'unreadable' });
	});

	test('unknown bytes are persisted without inventing a wake', async () => {
		const drive = { device: '/dev/sda', pool: 'tank', model: 'WD', serial: 'SERIAL123', state: 'STANDBY' };
		const db = await run(drive, ['UNKNOWN 0x7f']);
		expect(db.prepare('SELECT id FROM wake_events').all()).toHaveLength(0);
		expect(rows(db).at(-1)).toEqual({ raw_state: 'UNKNOWN 0x7f', tier: 'unreadable' });
	});

	test('an unsupported drive is still registered by serial and stamped present each tick', async () => {
		const db = await run(sas('UNSUPPORTED'), ['UNSUPPORTED']);
		const disk = db.prepare('SELECT serial, model, last_seen_at FROM disks').get() as {
			serial: string;
			model: string;
			last_seen_at: number | null;
		};
		expect(disk.serial).toBe('SERIAL123');
		expect(disk.model).toBe('SEAGATE ST4000NM0023');
		expect(disk.last_seen_at).not.toBeNull();
		expect(rows(db)).toEqual([{ raw_state: 'UNSUPPORTED', tier: 'unsupported' }]);
	});
});

describe('poller platter evidence (#302)', () => {
	function platterProbe(state: { current: string }, windows: unknown[]): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S-A' }],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			diskStats: async () => windows,
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function wakeOnce(db: ReturnType<typeof openMemoryDb>, windows: unknown[]) {
		const state = { current: 'STANDBY_Z' };
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: platterProbe(state, windows),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		await handle.started;
		state.current = 'ACTIVE';
		await new Promise(r => setTimeout(r, 1_300));
		await handle.stop();
	}

	function memberRow(db: ReturnType<typeof openMemoryDb>) {
		return db.prepare('SELECT * FROM wake_event_disks').get() as Record<string, number | null>;
	}

	test('records what the platter completed, keyed off the kernel name', async () => {
		const db = openMemoryDb();
		const now = new Date();
		await wakeOnce(db, [
			{
				device: 'sda',
				from: new Date(now.getTime() - 30_000).toISOString(),
				to: now.toISOString(),
				delta: {
					reads_completed: 5,
					sectors_read: 128,
					writes_completed: 0,
					sectors_written: 0,
					io_ticks: 20,
					reset: false,
				},
			},
		]);

		const row = memberRow(db);
		expect(row.io_sampled).toBe(1);
		expect(row.io_reads).toBe(5);
		expect(row.io_sectors_read).toBe(128);
		expect(row.io_writes).toBe(0);
	});

	// The zero-I/O wake #302 exists to make visible.
	test('a wake with no completed I/O is recorded as measured, not missing', async () => {
		const db = openMemoryDb();
		const now = new Date();
		await wakeOnce(db, [
			{
				device: 'sda',
				from: new Date(now.getTime() - 30_000).toISOString(),
				to: now.toISOString(),
				delta: {
					reads_completed: 0,
					sectors_read: 0,
					writes_completed: 0,
					sectors_written: 0,
					io_ticks: 0,
					reset: false,
				},
			},
		]);

		const row = memberRow(db);
		expect(row.io_sampled).toBe(1);
		expect(row.io_reads).toBe(0);
		expect(row.io_writes).toBe(0);
	});

	test('a probe that cannot answer costs the evidence, not the wake', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY_Z' };
		const probe = {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S-A' }],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			diskStats: async () => {
				throw new Error('no such route');
			},
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 1 });
		await handle.started;
		state.current = 'ACTIVE';
		await new Promise(r => setTimeout(r, 1_300));
		await handle.stop();

		expect((db.prepare('SELECT COUNT(*) AS n FROM wake_events').get() as { n: number }).n).toBe(1);
		const row = memberRow(db);
		expect(row.io_sampled).toBe(0);
		expect(row.io_reads).toBeNull();
	});
});

describe('poller continuous platter I/O (#402)', () => {
	test('records a drive that never wakes, keyed off its kernel name', async () => {
		const db = openMemoryDb();
		const probe = {
			describe: () => 'fake',
			drives: async () => [
				{ device: '/dev/sda', pool: 'tank', model: 'WD', state: 'ACTIVE', serial: 'SERIAL123' },
				{
					device: '/dev/disk/by-id/ata-FAKEMODEL_SERIAL456',
					pool: 'tank',
					model: 'WD',
					state: 'ACTIVE',
					serial: 'SERIAL456',
				},
			],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			diskStats: async (at: number, window: number) =>
				['sda', 'ata-FAKEMODEL_SERIAL456'].map(device => ({
					device,
					from: new Date((at - window) * 1000).toISOString(),
					to: new Date((at + window) * 1000).toISOString(),
					delta: {
						reads_completed: 0,
						sectors_read: 0,
						writes_completed: 3,
						sectors_written: 24,
						io_ticks: 1,
						reset: false,
					},
				})),
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 60 });
		await handle.started;
		await handle.stop();

		const rows = db
			.prepare(
				'SELECT d.serial, COUNT(*) AS n, SUM(p.writes) AS writes FROM platter_io p JOIN disks d ON d.id = p.disk_id GROUP BY d.serial',
			)
			.all() as { serial: string; n: number; writes: number }[];
		expect(rows).toHaveLength(1);
		expect(rows[0]!.serial).toBe('SERIAL123');
		expect(rows[0]!.writes).toBe(rows[0]!.n * 3);
	});
});

describe('alert engine decoupled from probe readiness (#124)', () => {
	// A probe that never answers: the loop stays in its startup wait forever,
	// but the alerts schedule must still evaluate rules.
	function deadProbe(): ProbeClient {
		return {
			describe: () => 'dead',
			drives: async () => {
				throw new Error('connection refused');
			},
		} as unknown as ProbeClient;
	}

	test('probe_unreachable fires while the probe never comes up', async () => {
		const db = openMemoryDb();
		// A stale contact stamp from a "previous run", well past the 90s grace floor.
		db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('probe_last_contact', ?, unixepoch())").run(
			String(Math.floor(Date.now() / 1000) - 3600),
		);

		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: deadProbe(),
			log: silent,
			intervalOverrideSeconds: 1,
		});
		handle.started.catch(() => {}); // never resolves — the probe never comes up

		await new Promise(r => setTimeout(r, 1_500)); // first alerts pass lands at ~1s
		const keys = (db.prepare('SELECT key FROM alerts WHERE cleared_at IS NULL').all() as { key: string }[]).map(
			r => r.key,
		);
		expect(keys).toContain('probe_unreachable:probe');

		await handle.stop();
	});
});

describe('poller retention prune', () => {
	function setRetention(db: ReturnType<typeof openMemoryDb>, days: number): void {
		db.prepare('UPDATE config SET value = ? WHERE key = ?').run(String(days), 'retention_days');
	}

	test('prunes records older than retention_days on start', async () => {
		const db = openMemoryDb();
		setRetention(db, 90);
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', now - 200 * 86_400); // older than 90d
		insertState(db, '/dev/sda', 'IDLE_A', 'spinning', now - 1 * 86_400); // recent

		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent });
		await handle.started;
		await handle.stop();

		const rows = db.prepare('SELECT recorded_at FROM disk_states').all() as {
			recorded_at: number;
		}[];
		expect(rows).toHaveLength(1);
		expect(rows[0]!.recorded_at).toBe(now - 1 * 86_400);
	});

	test('keeps everything when retention_days is 0 (the default)', async () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', now - 200 * 86_400); // ancient, but kept forever
		insertState(db, '/dev/sda', 'IDLE_A', 'spinning', now - 1 * 86_400);

		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent });
		await handle.started;
		await handle.stop();

		const rows = db.prepare('SELECT recorded_at FROM disk_states').all() as {
			recorded_at: number;
		}[];
		expect(rows).toHaveLength(2);
	});

	function seedExpiredSessions(db: ReturnType<typeof openMemoryDb>) {
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
			INSERT INTO io_sessions (process_name, pool, started_at, ended_at, open, capture_kind)
			SELECT 'worker', 'tank', i, i, 0, 'ebpf_io' FROM n`);
		db.exec("INSERT INTO capture_spans (pool, stream, started_at, last_at) VALUES ('tank', 'reads', 1, 2)");
	}
	const count = (db: ReturnType<typeof openMemoryDb>, table: string) =>
		db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
	const turns = async (n: number) => {
		for (let i = 0; i < n; i++) await new Promise<void>(resolve => setImmediate(resolve));
	};

	test('clears a session backlog, then its coverage', async () => {
		const db = openMemoryDb();
		seedExpiredSessions(db);
		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent });
		await handle.started;
		expect(count(db, 'io_sessions')).toBeGreaterThan(0);
		expect(count(db, 'capture_spans')).toBe(1);
		const deadline = performance.now() + 2_000;
		while (count(db, 'capture_spans') > 0 && performance.now() < deadline) await turns(1);
		expect(count(db, 'capture_spans')).toBe(0);
		expect(count(db, 'io_sessions')).toBe(0);
		await handle.stop();
	});

	const interruptions: [string, (db: ReturnType<typeof openMemoryDb>, handle: PollerHandle) => unknown][] = [
		['stop', (_db, handle) => handle.stop()],
		['a replaced database', (_db, handle) => handle.renewSession()],
		[
			'unlimited retention',
			db => db.prepare("UPDATE config SET value = '0' WHERE key = 'continuous_retention_days'").run(),
		],
	];
	test.each(interruptions)('%s ends a session prune in progress', async (_name, interrupt) => {
		const db = openMemoryDb();
		seedExpiredSessions(db);
		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log: silent });
		await handle.started;
		await interrupt(db, handle);
		const left = count(db, 'io_sessions');
		expect(left).toBeGreaterThan(0);
		await turns(30);
		expect(count(db, 'io_sessions')).toBe(left);
		expect(count(db, 'capture_spans')).toBe(1);
		await handle.stop();
	});

	test('logs a failed session prune and retains capture coverage', async () => {
		const db = openMemoryDb();
		seedExpiredSessions(db);
		db.exec(`CREATE TRIGGER fail_prune BEFORE DELETE ON io_sessions WHEN OLD.id = 1100
			BEGIN SELECT RAISE(ABORT, 'test prune failure'); END`);
		const warnings: string[] = [];
		const log = { ...silent, warn: (message: string) => void warnings.push(message) };
		const handle = startPoller({ db, stream: new EventStream(), probe: fakeProbe(), log });
		await handle.started;
		await turns(30);
		expect(warnings).toContain('io_sessions prune failed');
		expect(count(db, 'capture_spans')).toBe(1);
		await handle.stop();
	});
});

// Placement facts (#130 part B) ride /info and are stamped into config for the
// pool_appdata rule to read.
describe('poller placement facts', () => {
	function probeWithInfo(info: Record<string, unknown>): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S1' }],
			health: async () => {},
			info: async () => info,
			pools: async () => [],
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function runOneTick(db: ReturnType<typeof openMemoryDb>, probe: ProbeClient): Promise<void> {
		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();
	}

	function storedPlacement(db: ReturnType<typeof openMemoryDb>): string | undefined {
		const row = db.prepare("SELECT value FROM config WHERE key = 'pool_placement'").get() as
			| { value: string }
			| undefined;
		return row?.value;
	}

	test('stamps the placement array reported by /info', async () => {
		const db = openMemoryDb();
		const facts = [{ kind: 'system_dataset', pool: 'pool2', dataset: 'pool2/.system', path: '/var/db/system' }];
		await runOneTick(db, probeWithInfo({ monitored_devices: [], placement: facts }));
		expect(JSON.parse(storedPlacement(db)!)).toEqual(facts);
	});

	test('an empty array is stamped as such — "looked, found nothing" is a real answer', async () => {
		const db = openMemoryDb();
		await runOneTick(db, probeWithInfo({ monitored_devices: [], placement: [] }));
		expect(storedPlacement(db)).toBe('[]');
	});

	test('a probe that cannot report placement clears a stale stamp', async () => {
		const db = openMemoryDb();
		db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('pool_placement', ?, unixepoch())").run(
			JSON.stringify([{ kind: 'docker_root', pool: 'pool2', dataset: 'pool2/docker', path: '/mnt/pool2/docker' }]),
		);
		await runOneTick(db, probeWithInfo({ monitored_devices: [] }));
		expect(storedPlacement(db)).toBeUndefined();
	});
});

test('poller replaces sensor failures on each report and removes them when omitted', async () => {
	const db = openMemoryDb();
	const failure = { name: 'diskstats', failures: 2, last_error: 'example read failed', last_error_at: 1_700_000_000 };
	const refresh = async (sensor_failures?: Awaited<ReturnType<ProbeClient['info']>>['sensor_failures']) => {
		const probe = fakeProbe();
		const info = await probe.info();
		probe.info = async () => ({ ...info, sensor_failures });
		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent });
		try {
			await handle.started;
			return getDaemonStatus(db).sensor_failures;
		} finally {
			await handle.stop();
		}
	};

	const stopped = [{ ...failure, running: false }];
	const recovered = [{ ...failure, running: true }];
	expect(await refresh(stopped)).toEqual(stopped);
	expect(await refresh(recovered)).toEqual(recovered);
	expect(await refresh([])).toEqual([]);
	expect(await refresh()).toBeUndefined();
	db.close();
});

// Dataset attachments (#235) come from their own route and are reconciled into
// time-bounded rows rather than stamped into config.
describe('poller dataset attachments', () => {
	function probeWithAttachments(datasetAttachments: () => Promise<unknown>): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S1' }],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			pools: async () => [],
			datasetAttachments,
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function runOneTick(db: ReturnType<typeof openMemoryDb>, probe: ProbeClient): Promise<void> {
		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();
	}

	function rows(db: ReturnType<typeof openMemoryDb>) {
		return db.prepare('SELECT dataset, type, names, retired_at FROM dataset_attachments').all() as {
			dataset: string;
			type: string;
			names: string;
			retired_at: number | null;
		}[];
	}

	test('reconciles what the probe swept', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => ({
				datasets: [
					{
						dataset: 'pool2/shared',
						path: '/mnt/pool2/shared',
						attachments: [{ type: 'SMB Share', service: 'cifs', names: ['Shared'] }],
					},
				],
			})),
		);
		expect(rows(db)).toEqual([{ dataset: 'pool2/shared', type: 'SMB Share', names: '["Shared"]', retired_at: null }]);
	});

	// An exported pool shrinks the probe's mount table, so the sweep is complete
	// over what is left. Retiring against that reads an export as a deletion.
	test('a dataset outside the sweep keeps its rows', async () => {
		const db = openMemoryDb();
		storedRow(db);

		await runOneTick(
			db,
			probeWithAttachments(async () => ({ datasets: [], swept: ['pool2/other'] })),
		);

		expect(rows(db)[0]!.retired_at).toBeNull();
	});

	test('a dataset inside the sweep with nothing on it is retired', async () => {
		const db = openMemoryDb();
		storedRow(db);

		await runOneTick(
			db,
			probeWithAttachments(async () => ({ datasets: [], swept: ['pool2/shared'] })),
		);

		expect(rows(db)[0]!.retired_at).not.toBeNull();
	});

	function storedRow(db: ReturnType<typeof openMemoryDb>) {
		db.prepare(
			`INSERT INTO dataset_attachments (dataset, path, type, service, names, first_seen_at, last_seen_at)
         VALUES ('pool2/shared', '/mnt/pool2/shared', 'SMB Share', 'cifs', '["Shared"]', 1, 1)`,
		).run();
	}

	test('a probe with no such route retires the stored rows without deleting them', async () => {
		const db = openMemoryDb();
		storedRow(db);

		await runOneTick(
			db,
			probeWithAttachments(async () => {
				throw new ProbeHttpError('probe /platform/attachments: status 404', 404);
			}),
		);

		const stored = rows(db);
		expect(stored).toHaveLength(1);
		expect(stored[0]!.retired_at).not.toBeNull();
	});

	// Retiring is how a removed share is recorded, so a middlewared restart —
	// or a probe restarting before it has swept — must not write one into the
	// history of every share on the NAS.
	test('a probe that could not answer this tick leaves the stored rows open', async () => {
		const db = openMemoryDb();
		storedRow(db);

		await runOneTick(
			db,
			probeWithAttachments(async () => {
				throw new ProbeHttpError('probe /platform/attachments: status 503', 503);
			}),
		);

		expect(rows(db)[0]!.retired_at).toBeNull();
	});

	const syncStamp = (db: ReturnType<typeof openMemoryDb>) =>
		JSON.parse(
			(db.prepare("SELECT value FROM config WHERE key = 'attachments_sync'").get() as { value: string }).value,
		);

	test('a sweep stamps what it covered, for the inspection row (#401)', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => ({ datasets: [], swept: ['pool2/a'] })),
		);

		expect(syncStamp(db)).toMatchObject({ swept: ['pool2/a'], error: null });
		expect(syncStamp(db).ok_at).toBeNumber();
	});

	// The probe serves its cached sweep while every call fails, so the time core
	// fetched it says nothing about how fresh it is.
	test('the stamp carries when the probe swept, not when core asked', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => ({ datasets: [], swept: ['pool2/a'], swept_at: 1_700_000_000 })),
		);

		expect(syncStamp(db).ok_at).toBe(1_700_000_000);
	});

	test("the probe's first sweep still running is not stamped as a failure", async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => {
				throw new ProbeHttpError(
					'probe /platform/attachments: status 503: attachments sweep pending',
					503,
					'attachments sweep pending',
				);
			}),
		);

		expect(db.prepare("SELECT 1 FROM config WHERE key = 'attachments_sync'").get()).toBeNull();
	});

	test('a sweep held back for sleeping drives is stamped as waiting, retires nothing and warns of nothing', async () => {
		const db = openMemoryDb();
		storedRow(db);
		const warned: string[] = [];
		const log = { ...silent, warn: (msg: string, attrs?: object) => void warned.push(msg + JSON.stringify(attrs)) };
		const probe = probeWithAttachments(async () => {
			const body = 'attachments sweep waiting for drives';
			throw new ProbeHttpError(`probe /platform/attachments: status 503: ${body}`, 503, body);
		});
		const handle = startPoller({ db, stream: new EventStream(), probe, log, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();

		expect(syncStamp(db)).toEqual({ ok_at: null, swept: [], failed_at: null, error: null, waiting: true });
		expect(rows(db)[0]!.retired_at).toBeNull();
		expect(warned.filter(line => line.includes('attachment'))).toEqual([]);
	});

	test('a served sweep carries whether the next one is waiting', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => ({ datasets: [], swept: ['pool2/a'], swept_at: 1_700_000_000, waiting: true })),
		);

		expect(syncStamp(db)).toMatchObject({ ok_at: 1_700_000_000, waiting: true });
	});

	test('a probe that has never swept stamps the failure and no sweep', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAttachments(async () => {
				throw new ProbeHttpError('probe /platform/attachments: status 503', 503);
			}),
		);

		expect(syncStamp(db)).toMatchObject({ ok_at: null, error: 'probe /platform/attachments: status 503' });
	});

	test('a transport failure leaves them open too', async () => {
		const db = openMemoryDb();
		storedRow(db);

		await runOneTick(
			db,
			probeWithAttachments(async () => {
				throw new Error('socket hang up');
			}),
		);

		expect(rows(db)[0]!.retired_at).toBeNull();
	});
});

describe('poller dataset atime (#77)', () => {
	function probeWithAtime(datasetAtime: () => Promise<unknown>): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S1' }],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			pools: async () => [],
			datasetAtime,
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function runOneTick(db: ReturnType<typeof openMemoryDb>, probe: ProbeClient): Promise<void> {
		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();
	}

	const stored = (db: ReturnType<typeof openMemoryDb>) =>
		(db.prepare("SELECT value FROM config WHERE key = 'dataset_atime'").get() as { value: string } | null)?.value;
	const fact = {
		dataset: 'pool2/media',
		atime: 'on',
		atime_source: 'local',
		relatime: 'off',
		relatime_source: 'local',
	};

	test('stamps what the probe read', async () => {
		const db = openMemoryDb();
		await runOneTick(
			db,
			probeWithAtime(async () => ({ datasets: [fact] })),
		);
		expect(JSON.parse(stored(db)!)).toEqual([fact]);
	});

	test('a probe with no such route deletes the stale key', async () => {
		const db = openMemoryDb();
		upsertConfig(db, { dataset_atime: JSON.stringify([fact]) });
		await runOneTick(
			db,
			probeWithAtime(async () => {
				throw new ProbeHttpError('probe /zfs/atime: status 404', 404);
			}),
		);
		expect(stored(db)).toBeUndefined();
	});

	test('a probe that could not read this tick keeps the last answer', async () => {
		const db = openMemoryDb();
		upsertConfig(db, { dataset_atime: JSON.stringify([fact]) });
		await runOneTick(
			db,
			probeWithAtime(async () => {
				throw new ProbeHttpError('probe /zfs/atime: status 503', 503);
			}),
		);
		expect(JSON.parse(stored(db)!)).toEqual([fact]);
	});
});

// Regression: the probe's sensor endpoints marshal an empty Go slice as JSON
// `null`, not `[]`. The poller dereferenced that null while attributing a wake,
// which rejected the tick; the unguarded poll callback turned that rejection
// into a process exit, so every wake killed the service and no wake_event was
// ever written. Both halves are covered here.
describe('poller wake attribution robustness', () => {
	// A probe reporting one pooled drive whose state the test flips, with every
	// sensor endpoint returning JSON `null` the way the Go probe did.
	function nullSensorProbe(state: { current: string }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S1' }],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
			}),
			pools: async () => [],
			zfsActivity: async () => null,
			zfsTxgs: async () => null,
			zfsSnapshots: async () => null,
			journalEntries: async () => null,
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	test('records the wake when every sensor endpoint returns null', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY' };
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: nullSensorProbe(state),
			log: silent,
			intervalOverrideSeconds: 0.01,
		});
		await handle.started;

		// First tick observed STANDBY; now spin up so the next tick sees a wake.
		state.current = 'ACTIVE';
		await Bun.sleep(120);
		await handle.stop();

		const wakes = db.prepare('SELECT id, pool FROM wake_events').all() as { id: number; pool: string }[];
		expect(wakes).toHaveLength(1);
		expect(wakes[0]!.pool).toBe('tank');
	});

	test('a snapshot run in the window is recorded as a zfs cause of the wake (#338)', async () => {
		const db = openMemoryDb();
		const state = { current: 'STANDBY' };
		const probe = {
			...nullSensorProbe(state),
			zfsSnapshots: async () => {
				const at = new Date().toISOString();
				return [
					{ pool: 'tank', op: 'destroy', dataset: 'tank/media', names: ['auto-1'], count: 4, start: at, end: at },
				];
			},
		} as unknown as ProbeClient;
		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		state.current = 'ACTIVE';
		await Bun.sleep(120);
		await handle.stop();

		const rows = db
			.prepare("SELECT process_name, dataset, detail FROM wake_attributions WHERE source = 'zfs'")
			.all() as { process_name: string; dataset: string; detail: string }[];
		expect(rows).toEqual([
			{ process_name: 'ZFS snapshot destroy', dataset: 'tank/media', detail: '4 snapshots under tank/media · @auto-1' },
		]);
	});

	test('survives a throwing tick and keeps polling', async () => {
		const db = openMemoryDb();
		const state = { current: 'ACTIVE' };
		const errors: string[] = [];
		let driveCalls = 0;
		const probe = {
			describe: () => 'fake',
			drives: async () => {
				driveCalls++;
				if (state.current === 'BROKEN') return [null] as never;
				return [{ device: '/dev/sda', pool: 'tank', model: 'WD', state: state.current, serial: 'S1' }];
			},
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
			}),
			pools: async () => [],
			zfsActivity: async () => [],
			// A malformed payload only costs that source, not the wake or the tick.
			zfsTxgs: async () => [null],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe,
			log: { ...silent, error: (m: string) => errors.push(m) },
			intervalOverrideSeconds: 0.01,
		});
		await handle.started;

		state.current = 'STANDBY';
		await Bun.sleep(60);
		state.current = 'ACTIVE';
		await Bun.sleep(60);
		state.current = 'BROKEN';
		await Bun.sleep(60);
		state.current = 'ACTIVE';

		const afterThrow = driveCalls;
		await Bun.sleep(120);
		await handle.stop();

		expect(errors.some(m => m.includes('poll tick failed'))).toBe(true);
		// Still ticking: the throw was contained instead of killing the loop.
		expect(driveCalls).toBeGreaterThan(afterThrow);
	});
});

describe('poller probe compatibility (#33)', () => {
	// A probe in diagnostic mode: /info answers with compat.ok false,
	// /diagnostics carries the detail, and every functional endpoint 503s.
	function diagnosticModeProbe(counts: { drives: number; diagnostics: number }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => {
				counts.drives++;
				throw new Error('probe request failed: 503 unmet dependencies');
			},
			pools: async () => {
				throw new Error('probe request failed: 503 unmet dependencies');
			},
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
				compat: { ok: false, warn: false },
			}),
			diagnostics: async () => {
				counts.diagnostics++;
				return {
					ok: false,
					checks: [
						{
							name: 'zfs',
							required: '>=2.3.0',
							found: '2.2.2',
							status: 'fail',
							detail: 'the host has zfs 2.2.2 but the probe needs >= 2.3.0',
						},
					],
				};
			},
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	test('records the compat verdict and stops polling the 503 endpoints', async () => {
		const db = openMemoryDb();
		const counts = { drives: 0, diagnostics: 0 };
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: diagnosticModeProbe(counts),
			log: silent,
		});
		await handle.started;
		await handle.stop();

		const cfg = (key: string) =>
			(db.prepare('SELECT value FROM config WHERE key=?').get(key) as { value: string } | null)?.value;

		expect(cfg('probe_compat_ok')).toBe('0');
		expect(JSON.parse(cfg('probe_compat_checks')!)).toHaveLength(1);
		expect(counts.diagnostics).toBeGreaterThan(0);

		// Contact must be stamped from /info, not /drives. Without this the
		// probe looks unreachable, probe_unreachable fires (wrong diagnosis) and
		// probe_incompatible is suppressed (right one) — exactly inverted.
		const contact = parseInt(cfg('probe_last_contact')!, 10);
		expect(Number.isFinite(contact)).toBe(true);
		expect(Math.abs(contact - Math.floor(Date.now() / 1000))).toBeLessThan(30);

		// And the endpoints that would only 503 are left alone.
		expect(counts.drives).toBe(0);
	});

	test('a degraded-but-passing probe keeps polling and still records the detail', async () => {
		const db = openMemoryDb();
		let drivesCalls = 0;
		const probe = {
			describe: () => 'fake',
			drives: async () => {
				drivesCalls++;
				return [];
			},
			pools: async () => [],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
				compat: { ok: true, warn: true },
			}),
			diagnostics: async () => ({
				ok: true,
				checks: [
					{
						name: 'journalctl',
						required: 'present',
						found: '',
						status: 'warn',
						detail: 'the host does not provide journalctl',
					},
				],
			}),
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent });
		await handle.started;
		await handle.stop();

		const cfg = (key: string) =>
			(db.prepare('SELECT value FROM config WHERE key=?').get(key) as { value: string } | null)?.value;

		expect(cfg('probe_compat_ok')).toBe('1');
		expect(JSON.parse(cfg('probe_compat_checks')!)[0].name).toBe('journalctl');
		expect(drivesCalls).toBeGreaterThan(0);
	});

	// A probe predating #33 sends no compat block. That must read as "no
	// verdict" — not as a failure that suspends polling.
	test('a probe with no compat block polls normally and stores no verdict', async () => {
		const db = openMemoryDb();
		let drivesCalls = 0;
		const probe = {
			describe: () => 'fake',
			drives: async () => {
				drivesCalls++;
				return [];
			},
			pools: async () => [],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
			}),
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent });
		await handle.started;
		await handle.stop();

		const row = db.prepare('SELECT value FROM config WHERE key=?').get('probe_compat_ok');
		expect(row).toBeNull();
		expect(drivesCalls).toBeGreaterThan(0);
	});
});

describe('poller discovery pending (#231)', () => {
	function probeWith(info: () => Record<string, unknown>, counts: { drives: number }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => {
				counts.drives++;
				return [];
			},
			pools: async () => [],
			health: async () => {},
			info: async () => info(),
			diagnostics: async () => ({ ok: true, checks: [] }),
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	// Before middlewared first answers, the probe 503s its functional routes.
	// That is not incompatibility, and nothing is being recorded.
	test('a probe waiting for pool membership is neither polled nor incompatible', async () => {
		const db = openMemoryDb();
		const counts = { drives: 0 };
		const info = () => ({
			monitored_devices: [],
			compat: { ok: true, warn: false },
			discovery: { stale: true, pending: true },
		});
		const handle = startPoller({ db, stream: new EventStream(), probe: probeWith(info, counts), log: silent });
		await handle.started;
		await handle.stop();

		const cfg = (key: string) =>
			(db.prepare('SELECT value FROM config WHERE key=?').get(key) as { value: string } | null)?.value;
		expect(cfg('probe_compat_ok')).toBe('1');
		expect(cfg('probe_discovery_pending')).toBe('1');
		expect(cfg('probe_last_contact')).toBeDefined();
		expect(counts.drives).toBe(0);
	});
});

describe('poller compat report caching (#33)', () => {
	// The preflight report is a startup snapshot on the probe — it cannot change
	// without a restart. Fetching it every tick would be pure waste, and fetching
	// it only on failure would leave the System page with nothing to show.
	function countingProbe(counts: { diagnostics: number }, compat: { ok: boolean; warn: boolean }): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => [],
			pools: async () => [],
			// /health is a bare 200 with no body (#88).
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
				compat,
			}),
			diagnostics: async () => {
				counts.diagnostics++;
				return {
					ok: compat.ok,
					checks: [{ name: 'zfs', required: '>=2.3.0', found: '2.3.2', status: 'ok', detail: '' }],
				};
			},
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	test('a clean probe still yields a full check list for the System page', async () => {
		const db = openMemoryDb();
		const counts = { diagnostics: 0 };
		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: countingProbe(counts, { ok: true, warn: false }),
			log: silent,
		});
		await handle.started;
		await handle.stop();

		const checks = JSON.parse(
			(db.prepare('SELECT value FROM config WHERE key=?').get('probe_compat_checks') as { value: string }).value,
		);
		expect(checks).toHaveLength(1);
		expect(checks[0].name).toBe('zfs');
		// Fetched, but not on a loop.
		expect(counts.diagnostics).toBe(1);
	});

	test('repeated ticks with an unchanged verdict do not re-fetch the report', async () => {
		const db = openMemoryDb();
		const counts = { diagnostics: 0 };
		// A 1s poll interval so several ticks land inside the test's lifetime.
		db.prepare(
			`INSERT INTO config (key, value, updated_at) VALUES ('poll_interval_seconds','1',unixepoch())
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		).run();

		const handle = startPoller({
			db,
			stream: new EventStream(),
			probe: countingProbe(counts, { ok: true, warn: true }),
			log: silent,
		});
		await handle.started;
		await new Promise(r => setTimeout(r, 2_500));
		await handle.stop();

		expect(counts.diagnostics).toBe(1);
	});
});

describe('poller maintenance spans', () => {
	test('a span opens at the earliest sample the probe returned, not the newest', async () => {
		const db = openMemoryDb();
		const probe = {
			describe: () => 'fake',
			drives: async () => [{ device: '/dev/sda', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S1' }],
			health: async () => {},
			info: async () => ({ monitored_devices: [] }),
			pools: async () => [{ name: 'pool2', health: 'ONLINE' }],
			zfsActivity: async () => [
				{ pool: 'pool2', kind: 'scrub', at: '2023-11-14T22:13:50Z' },
				{ pool: 'pool2', kind: 'scrub', at: '2023-11-14T22:13:20Z' },
				{ pool: 'pool2', kind: 'scrub', at: '2023-11-14T22:13:35Z' },
			],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();

		const at = (iso: string) => Date.parse(iso) / 1000;
		expect(db.prepare('SELECT kind, started_at, last_seen_at FROM maintenance_spans').all()).toEqual([
			{ kind: 'scrub', started_at: at('2023-11-14T22:13:20Z'), last_seen_at: at('2023-11-14T22:13:50Z') },
		]);
	});
});

describe('poller and switched-off pools (#143)', () => {
	test('asks the probe to skip them, and drops their drives if it does not', async () => {
		const db = openMemoryDb();
		db.prepare("INSERT INTO disabled_pools (pool) VALUES ('tank')").run();
		const asked: string[][] = [];
		const probe = {
			...fakeProbe(),
			// A probe predating exclude_pools answers with every drive regardless.
			drives: async (_signal?: AbortSignal, _epc?: number, exclude: string[] = []) => {
				asked.push(exclude);
				return [
					{ device: '/dev/sda', pool: 'tank', model: 'WD', state: 'ACTIVE', serial: 'S-A' },
					{ device: '/dev/sdb', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S-B' },
				];
			},
		} as unknown as ProbeClient;

		const handle = startPoller({ db, stream: new EventStream(), probe, log: silent });
		await handle.started;
		await handle.stop();

		expect(asked[0]).toEqual(['tank']);
		const devices = (db.prepare('SELECT device FROM pool_memberships').all() as { device: string }[]).map(
			r => r.device,
		);
		expect(devices).toEqual(['/dev/sdb']);
	});
});

// The timer-reset row (#409) reads power state only where a tick actually read it.
describe('poller power-poll coverage', () => {
	function probe(info: Record<string, unknown>, drivesFail = false): ProbeClient {
		return {
			describe: () => 'fake',
			drives: async () => {
				if (drivesFail) throw new Error('drives unavailable');
				return [{ device: '/dev/sda', pool: 'pool2', model: 'WD', state: 'ACTIVE', serial: 'S1' }];
			},
			health: async () => {},
			info: async () => ({ monitored_devices: [], ...info }),
			pools: async () => [],
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			journalEntries: async () => [],
			sleep: async () => {},
		} as unknown as ProbeClient;
	}

	async function run(db: ReturnType<typeof openMemoryDb>, p: ProbeClient): Promise<void> {
		const handle = startPoller({ db, stream: new EventStream(), probe: p, log: silent, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(60);
		await handle.stop();
	}

	const spans = (db: ReturnType<typeof openMemoryDb>) =>
		(db.prepare('SELECT COUNT(*) AS n FROM power_poll_spans').get() as { n: number }).n;
	const since = (db: ReturnType<typeof openMemoryDb>) =>
		(db.prepare("SELECT value FROM config WHERE key = 'power_poll_since'").get() as { value: string } | null)?.value;

	test('a tick that read /drives records coverage, and the light poll is dated once', async () => {
		const db = openMemoryDb();
		await run(db, probe({ power_poll: 'check_power_mode' }));
		expect(spans(db)).toBe(1);
		const first = since(db);
		expect(Number(first)).toBeGreaterThan(0);
		await run(db, probe({ power_poll: 'check_power_mode' }));
		expect(since(db)).toBe(first);
	});

	test('a tick whose /drives failed records none, though the heartbeat runs', async () => {
		const db = openMemoryDb();
		await run(db, probe({ power_poll: 'check_power_mode' }, true));
		expect(spans(db)).toBe(0);
	});

	test('an outage or a failing /drives never makes a pool look gone', async () => {
		const db = openMemoryDb();
		const before = Math.floor(Date.now() / 1000) - 600;
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', model: 'WD', serial: 'S1' }, before);
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', model: 'WD', serial: 'S2' }, before - 600);
		recordPowerPoll(db, before, 60);

		await run(db, probe({}, true));
		expect([...reportedPools(db)]).toEqual(['pool2']);

		// Mid-tick: /drives has answered, but its drives are not registered yet.
		const midTick: string[][] = [];
		const recovering = {
			...probe({}),
			pools: async () => {
				midTick.push([...reportedPools(db)]);
				return [];
			},
		} as unknown as ProbeClient;
		await run(db, recovering);
		expect(midTick[0]).toEqual(['pool2']);
		expect([...reportedPools(db)]).toEqual(['pool2']);
	});

	test('coverage, disk state and membership use the same observation time', async () => {
		const db = openMemoryDb();
		// A JS clock an hour behind SQLite's unixepoch() exposes any stamp taken from the latter.
		setSystemTime(new Date(Date.now() - 3_600_000));
		const handle = startPoller({ db, stream: new EventStream(), probe: probe({}), log: silent });
		try {
			await handle.started;
			const poll = db.prepare('SELECT started_at FROM power_poll_spans').get() as { started_at: number };
			expect(db.prepare('SELECT recorded_at FROM disk_states').get()).toEqual({ recorded_at: poll.started_at });
			expect(db.prepare('SELECT joined_at FROM pool_memberships').get()).toEqual({ joined_at: poll.started_at });
			expect(db.prepare('SELECT last_seen_at FROM disks').get()).toEqual({ last_seen_at: poll.started_at });
		} finally {
			setSystemTime();
			await handle.stop();
		}
	});

	test('a probe that stops advertising the light poll clears its date', async () => {
		const db = openMemoryDb();
		db.prepare("INSERT INTO config (key, value) VALUES ('power_poll_since', '123')").run();
		await run(db, probe({}));
		expect(since(db)).toBeUndefined();
	});
});

describe('poll loop logging (#34, #400)', () => {
	function recordingLog() {
		const lines: Array<{ level: string; msg: string }> = [];
		const at = (level: string) => (msg: string) => void lines.push({ level, msg });
		return { lines, log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') } };
	}

	const notReady = (route: string, body: string) => async () => {
		throw new ProbeHttpError(`probe ${route}: status 503: ${body}`, 503, body);
	};

	function fakeProbe(over: Record<string, unknown>, calls: string[] = []): ProbeClient {
		const record =
			(name: string, fn: (...args: unknown[]) => Promise<unknown>) =>
			(...args: unknown[]) => {
				calls.push(name);
				return fn(...args);
			};
		const base: Record<string, (...args: unknown[]) => Promise<unknown>> = {
			health: async () => {},
			info: async () => ({
				monitored_devices: [],
				compat: { ok: true, warn: false },
				platform: { state: 'disabled', key_configured: false, capabilities: [] },
			}),
			diagnostics: async () => ({ ok: true, checks: [] }),
			drives: async () => [],
			pools: async () => [],
			datasetAttachments: notReady('/platform/attachments', 'no attachment sweep has succeeded'),
			scheduledTasks: notReady('/platform/schedules', 'schedules not read yet'),
			middlewareJobs: notReady('/platform/jobs', 'jobs not read yet'),
			datasetAtime: notReady('/zfs/atime', 'atime not read yet'),
			diskStats: async () => [],
			zfsActivity: async () => [],
			zfsTxgs: async () => [],
			zfsSnapshots: async () => [],
			journalEntries: async () => [],
			setLogLevel: async () => {},
			sleep: async () => {},
		};
		const merged = { ...base, ...over } as Record<string, (...args: unknown[]) => Promise<unknown>>;
		return {
			describe: () => 'fake',
			...Object.fromEntries(Object.entries(merged).map(([name, fn]) => [name, record(name, fn)])),
		} as unknown as ProbeClient;
	}

	async function runTicks(db: ReturnType<typeof openMemoryDb>, probe: ProbeClient, log: Logger, ms = 120) {
		const handle = startPoller({ db, stream: new EventStream(), probe, log, intervalOverrideSeconds: 0.01 });
		await handle.started;
		await Bun.sleep(ms);
		await handle.stop();
	}

	test('an install with no TrueNAS credential logs no warnings, tick after tick', async () => {
		const db = openMemoryDb();
		const { lines, log } = recordingLog();
		const calls: string[] = [];
		await runTicks(db, fakeProbe({}, calls), log);

		expect(lines.filter(l => l.level === 'warn' || l.level === 'error').map(l => l.msg)).toEqual([]);
		expect(calls).not.toContain('datasetAttachments');
		expect(calls).not.toContain('scheduledTasks');
		expect(calls).not.toContain('middlewareJobs');
		expect(calls).toContain('datasetAtime');
	});

	test('/pools failing, recovering and failing again warns each time it starts failing', async () => {
		const db = openMemoryDb();
		const { lines, log } = recordingLog();
		const script = ['fail', 'ok', 'fail'];
		const pools = async () => {
			if (script.shift() === 'fail') throw new Error('probe /pools: status 500');
			return [];
		};
		await runTicks(db, fakeProbe({ pools }), log);

		const about = lines.filter(l => l.msg.startsWith('probe /pools'));
		expect(about.map(l => `${l.level}:${l.msg}`)).toEqual([
			'warn:probe /pools failed; pool-health alerts inactive',
			'info:probe /pools answering again',
			'warn:probe /pools failed; pool-health alerts inactive',
			'info:probe /pools answering again',
		]);
	});

	test('the probe log level is replayed in diagnostic mode, before the compat gate', async () => {
		const db = openMemoryDb();
		db.prepare("INSERT INTO log_levels (service, level) VALUES ('probe', 'debug')").run();
		const calls: string[] = [];
		const info = async () => ({
			monitored_devices: [],
			compat: { ok: false, warn: false },
			log_level: 'info',
			log_level_boot: 'info',
		});
		await runTicks(db, fakeProbe({ info }, calls), silent, 40);

		expect(calls).toContain('setLogLevel');
		expect(calls).not.toContain('drives');
	});
});
