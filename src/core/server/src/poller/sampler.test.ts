import { describe, test, expect } from 'bun:test';
import { buildPoolGroups, readContinuousConfig, startSampler } from './sampler';
import { openMemoryDb } from '../db';
import { ProbeClient, type ProbeEvent } from './probe-client';
import { CoreLogger } from '../log';

const MOUNT_TABLE = {
	'/mnt/tank': 'tank',
	'/mnt/tank/shared': 'tank/shared',
	'/mnt/pool2': 'pool2',
};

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
		expect(jelly.readCount).toBe(2); // both reads collapse
		const rsync = groups.find(g => g.process_name === 'rsync')!;
		expect(rsync.pool).toBe('pool2');
	});

	// #423: one group per pool named the first dataset and credited the rest to it.
	test('a process touching N datasets in one pool is one group per dataset', () => {
		const groups = buildPoolGroups(
			[
				ev({ path: '/mnt/tank/shared/a.dat', process: 'smbd' }),
				ev({ path: '/mnt/tank/file', process: 'smbd' }),
				ev({ path: '/mnt/tank/shared/b.dat', process: 'smbd' }),
			],
			MOUNT_TABLE,
		);
		expect(groups.map(g => [g.pool, g.dataset, g.readCount])).toEqual([
			['tank', 'tank/shared', 2],
			['tank', 'tank', 1],
		]);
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

describe('sampler capture-queue overflow', () => {
	test('a rising overflow count warns once per rise', async () => {
		const db = openMemoryDb();
		db.prepare("UPDATE config SET value='1' WHERE key='continuous_sample_interval_seconds'").run();
		const records: { level: string; msg: string; since_last?: number }[] = [];
		const log = new CoreLogger('debug', [{ write: line => records.push(JSON.parse(line)) }]);
		const answers = [1, 1, 3];
		let calls = 0;
		const server = Bun.serve({
			port: 0,
			fetch() {
				const overflows = answers[Math.min(calls++, answers.length - 1)] ?? 0;
				return Response.json({ events: [], next_seq: 1, dropped: 0, overflows });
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
		const overflowWarns = () => records.filter(r => r.level === 'WARN' && r.msg.includes('capture queue overflowed'));
		try {
			const deadline = Date.now() + 9_000;
			while (calls < 4 && Date.now() < deadline) await Bun.sleep(10);
			// The primed count is a baseline, not news; only the later rise warns.
			expect(overflowWarns()).toHaveLength(1);
			expect(overflowWarns()[0]?.since_last).toBe(2);
		} finally {
			sampler.stop();
			server.stop(true);
			db.close();
		}
	}, 12_000);

	test('a probe restart resets the baseline instead of hiding new overflows', async () => {
		const db = openMemoryDb();
		db.prepare("UPDATE config SET value='1' WHERE key='continuous_sample_interval_seconds'").run();
		const records: { level: string; msg: string; since_last?: number }[] = [];
		const log = new CoreLogger('debug', [{ write: line => records.push(JSON.parse(line)) }]);
		const answers = [9, 0, 1];
		let calls = 0;
		const server = Bun.serve({
			port: 0,
			fetch() {
				const overflows = answers[Math.min(calls++, answers.length - 1)] ?? 0;
				return Response.json({ events: [], next_seq: 1, dropped: 0, overflows });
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
		const overflowWarns = () => records.filter(r => r.level === 'WARN' && r.msg.includes('capture queue overflowed'));
		try {
			const deadline = Date.now() + 9_000;
			while (calls < 4 && Date.now() < deadline) await Bun.sleep(10);
			expect(overflowWarns()).toHaveLength(1);
			expect(overflowWarns()[0]?.since_last).toBe(1);
		} finally {
			sampler.stop();
			server.stop(true);
			db.close();
		}
	}, 12_000);
});
