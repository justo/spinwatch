import { describe, test, expect } from 'bun:test';
import { buildPoolGroups, readContinuousConfig, startSampler } from './sampler';
import { openMemoryDb } from '../db';
import { ProbeClient, type ProbeEvent } from './probe-client';
import { SessionTable } from './sessions';
import { CoreLogger } from '../log';

const MOUNT_TABLE = {
	'/mnt/tank': 'tank',
	'/mnt/tank/shared': 'tank/shared',
	'/mnt/pool2': 'pool2',
};

const at = (sec: number) => new Date(sec * 1000).toISOString();

function ev(p: Partial<ProbeEvent> & { path: string }): ProbeEvent {
	return {
		process: 'jellyfin',
		pid: 100,
		op: 'read',
		at: new Date(1000 * 1000).toISOString(),
		...p,
	};
}

describe('buildPoolGroups', () => {
	test('empty input → empty output', () => {
		expect(buildPoolGroups([], MOUNT_TABLE)).toEqual([]);
	});

	test('derives pool from dataset and groups by identity+pool', () => {
		const groups = buildPoolGroups(
			[
				ev({ path: '/mnt/tank/shared/a.dat', process: 'jellyfin' }),
				ev({ path: '/mnt/tank/shared/b.dat', process: 'jellyfin' }),
				ev({ path: '/mnt/pool2/backup', process: 'rsync' }),
			],
			MOUNT_TABLE,
		);

		expect(groups.length).toBe(2);
		const jelly = groups.find(g => g.process_name === 'jellyfin')!;
		expect(jelly.pool).toBe('tank');
		expect(jelly.readSeconds).toBe(1); // two reads in one second
		const rsync = groups.find(g => g.process_name === 'rsync')!;
		expect(rsync.pool).toBe('pool2');
	});

	// #423: one group per pool named the first dataset and credited the rest to it.
	test('a process touching N datasets in one pool is one group per dataset', () => {
		const groups = buildPoolGroups(
			[
				ev({ path: '/mnt/tank/shared/a.dat', process: 'smbd' }),
				ev({ path: '/mnt/tank/file', process: 'smbd' }),
				ev({ path: '/mnt/tank/shared/b.dat', process: 'smbd', at: at(1001) }),
			],
			MOUNT_TABLE,
		);
		expect(groups.map(g => [g.pool, g.dataset, g.readSeconds])).toEqual([
			['tank', 'tank/shared', 2],
			['tank', 'tank', 1],
		]);
	});

	test('PIDs of one identity count wall-clock seconds, not seconds per PID', () => {
		const events: ProbeEvent[] = [];
		for (let sec = 1000; sec < 1005; sec++) {
			for (const pid of [100, 101, 102]) {
				events.push(ev({ path: `/mnt/tank/shared/${pid}.dat`, process: 'rsync', pid, at: at(sec) }));
			}
		}
		const [g] = buildPoolGroups(events, MOUNT_TABLE);
		expect([g!.readSeconds, g!.writeSeconds]).toEqual([5, 0]);
	});

	test('interleaved reads and writes count each op by its own seconds', () => {
		const ops: [number, 'read' | 'write'][] = [
			[1000, 'read'],
			[1000, 'write'],
			[1001, 'read'],
			[1002, 'write'],
			[1002, 'read'],
			[1002, 'write'],
		];
		const [g] = buildPoolGroups(
			ops.map(([sec, op]) => ev({ path: '/mnt/tank/shared/a.dat', op, at: at(sec) })),
			MOUNT_TABLE,
		);
		expect([g!.readSeconds, g!.writeSeconds]).toEqual([3, 2]);
	});

	test('sessions of one identity across a pool’s datasets sum to its distinct seconds', () => {
		const events: ProbeEvent[] = [];
		for (let sec = 1000; sec < 1005; sec++) {
			events.push(ev({ path: '/mnt/tank/shared/a.dat', process: 'smbd', pid: 100, at: at(sec) }));
			events.push(ev({ path: '/mnt/tank/b.dat', process: 'smbd', pid: 101, at: at(sec) }));
			events.push(ev({ path: '/mnt/pool2/c.dat', process: 'smbd', pid: 101, at: at(sec) }));
		}
		const sessions = new SessionTable(120).ingest(buildPoolGroups(events, MOUNT_TABLE), 1005);
		const perPool = (pool: string) => sessions.filter(s => s.pool === pool).reduce((n, s) => n + s.read_seconds, 0);
		expect([perPool('tank'), perPool('pool2')]).toEqual([5, 5]);
	});

	test('events outside any ZFS mount are dropped (no pool)', () => {
		const groups = buildPoolGroups([ev({ path: '/var/log/syslog', process: 'rsyslogd' })], MOUNT_TABLE);
		expect(groups).toEqual([]);
	});
});

describe('readContinuousConfig', () => {
	test('defaults: feature on', () => {
		const db = openMemoryDb();
		const cfg = readContinuousConfig(db);
		expect(cfg.enabled).toBe(true);
		expect(cfg.sessionGapSeconds).toBe(120);
		expect(cfg.sampleIntervalSeconds).toBe(10);
		expect(cfg.retentionDays).toBe(7);
	});

	test('reads disabled + overrides from config', () => {
		const db = openMemoryDb();
		db.prepare("UPDATE config SET value='false' WHERE key='continuous_attribution_enabled'").run();
		db.prepare("UPDATE config SET value='300' WHERE key='session_gap_seconds'").run();
		const cfg = readContinuousConfig(db);
		expect(cfg.enabled).toBe(false);
		expect(cfg.sessionGapSeconds).toBe(300);
	});
});

// Exercise the actual HTTP error shape, cursor retries, and logging together.
describe('sampler drain retries', () => {
	for (const primed of [false, true]) {
		test(`${primed ? 'steady state' : 'startup'}: discovery waits quietly, failures warn once and recover`, async () => {
			const db = openMemoryDb();
			db.prepare("UPDATE config SET value='1' WHERE key='continuous_sample_interval_seconds'").run();
			const records: { level: string; msg: string }[] = [];
			const log = new CoreLogger('debug', [{ write: line => records.push(JSON.parse(line)) }]);
			const seen: number[] = [];
			let calls = 0;
			const server = Bun.serve({
				port: 0,
				fetch(req) {
					seen.push(Number(new URL(req.url).searchParams.get('since_seq')));
					const step = calls++ - (primed ? 1 : 0);
					if (step === 0 || step === 1) {
						return Response.json(
							{ error: 'discovery pending', detail: 'pool membership not read yet' },
							{ status: 503 },
						);
					}
					if (step === 2 || step === 3 || step === 5) {
						return new Response('middleware unavailable', { status: 503 });
					}
					return Response.json({ events: [], next_seq: 42, dropped: 0 });
				},
			});
			const sampler = startSampler({
				db,
				probe: new ProbeClient({ tcpUrl: `http://localhost:${server.port}` }),
				signal: new AbortController().signal,
				watchPaths: () => ['/mnt/tank'],
				mountTable: () => MOUNT_TABLE,
				log,
			});
			try {
				const deadline = Date.now() + 9_000;
				while (records.filter(r => r.level === 'WARN').length < 2 && Date.now() < deadline) {
					await Bun.sleep(10);
				}
				expect(records.filter(r => r.level === 'WARN')).toHaveLength(2);
				expect(records.filter(r => r.level === 'DEBUG')).toHaveLength(1);
				expect(records.filter(r => r.msg === 'continuous drain answering again')).toHaveLength(1);
				expect(records.some(r => JSON.stringify(r).includes('discovery pending'))).toBe(false);
				// Failed drains never advance the cursor; only a successful prime does.
				expect(seen).toEqual(primed ? [0, 42, 42, 42, 42, 42, 42] : [0, 0, 0, 0, 0, 42]);
			} finally {
				sampler.stop();
				server.stop(true);
				db.close();
			}
		}, 12_000);
	}
});
