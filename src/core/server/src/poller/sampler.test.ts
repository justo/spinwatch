import { describe, expect, test } from 'bun:test';
import { CaptureFeedStats } from '../captureHealth';
import { openMemoryDb, registerDisk } from '../db';
import { recordPowerPoll } from '../db/queries/powerPolls';
import { captureCoverage, captureLoss } from '../db/queries/captureSpans';
import { CoreLogger } from '../log';
import { type IoCaptureResult, ProbeClient } from './probe-client';
import { readContinuousConfig, startSampler } from './sampler';

const THROUGH_MS = 1_800_000_000_000;
const emptyDrain = (next_seq: number) =>
	Response.json({ rows: [], gaps: [], next_seq, dropped: 0, from_ms: 0, through_ms: THROUGH_MS });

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

test.concurrent.each([
	['same-feed eviction', 'feed-a', 'feed-a', true, 114, true, 114],
	['same-feed reset with retained history', 'feed-a', 'feed-a', true, 109, false, 100],
	['advanced history without a cursor reset', 'feed-a', 'feed-a', false, 114, false, 114],
	['new probe or clock epoch', 'feed-a', 'feed-b', true, 114, false, 120],
	['new epoch with a cursor in range', 'feed-a', 'feed-b', false, 114, false, 120],
	['legacy probe reset', undefined, undefined, true, 114, false, 120],
] as const)(
	'sampler coverage after %s',
	async (_name, before, after, cursorReset, retainedFrom, reported, recovered) => {
		const db = openMemoryDb();
		db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
		registerDisk(db, { device: '/dev/sda', pool: 'tank' }, 90);
		const drain = (next_seq: number, through: number, extra: Partial<IoCaptureResult>): IoCaptureResult => ({
			rows: [],
			gaps: [],
			next_seq,
			dropped: 0,
			from_ms: 90_000,
			through_ms: through * 1_000,
			...extra,
		});
		const seen: number[] = [];
		const probe = {
			ioDrain: async (since: number) => {
				seen.push(since);
				if (since === 0) return drain(10, 100, { generation: before });
				if (since === 10) return drain(20, 110, { generation: before });
				if (since === 20) {
					registerDisk(db, { device: '/dev/sdb', pool: 'pool2' }, 113);
					return drain(30, 120, { generation: after, from_ms: retainedFrom * 1_000, cursor_reset: cursorReset });
				}
				return drain(40, 130, { generation: after, from_ms: retainedFrom * 1_000 });
			},
		} as unknown as ProbeClient;
		const handle = startSampler({
			db,
			probe,
			signal: new AbortController().signal,
			capturing: () => true,
			log: new CoreLogger('error', []),
		});
		try {
			const window = { from: 90, to: 130 };
			const spans = () => captureCoverage(db, 'tank', window).activity;
			const deadline = performance.now() + 4_500;
			while (spans().at(-1)?.to !== 130 && performance.now() < deadline) await Bun.sleep(10);
			expect(seen).toEqual([0, 10, 20, 30]);
			expect(spans()).toEqual(
				recovered === 100
					? [{ from: 100, to: 130 }]
					: [
							{ from: 100, to: 110 },
							{ from: recovered, to: 130 },
						],
			);
			const loss = reported ? [{ from: 110, to: 114 }] : [];
			expect(captureLoss(db, 'tank', window)).toEqual({ activity: loss, reads: loss, writers: [] });
			expect(captureLoss(db, 'pool2', window)).toEqual({ activity: [], reads: [], writers: [] });
		} finally {
			handle.stop();
			db.close();
		}
	},
	6_000,
);

test('an exported pool gains no coverage', async () => {
	const db = openMemoryDb();
	db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	const now = Math.floor(Date.now() / 1_000);
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, 90);
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL456' }, 90);
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, now);
	recordPowerPoll(db, now, 60);
	let through = 100;
	const probe = {
		ioDrain: async () => {
			through += 10;
			return { rows: [], gaps: [], next_seq: through, dropped: 0, from_ms: 90_000, through_ms: through * 1_000 };
		},
	} as unknown as ProbeClient;
	const handle = startSampler({
		db,
		probe,
		signal: new AbortController().signal,
		capturing: () => true,
		log: new CoreLogger('error', []),
	});
	try {
		const covered = (pool: string) => captureCoverage(db, pool, { from: 90, to: 200 }).activity;
		const deadline = performance.now() + 4_500;
		while (covered('tank').length === 0 && performance.now() < deadline) await Bun.sleep(10);
		expect(covered('tank')).toEqual([{ from: 110, to: 120 }]);
		expect(covered('pool2')).toEqual([]);
	} finally {
		handle.stop();
		db.close();
	}
}, 6_000);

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
					return emptyDrain(42);
				},
			});
			const sampler = startSampler({
				db,
				probe: new ProbeClient({ tcpUrl: `http://localhost:${server.port}` }),
				signal: new AbortController().signal,
				capturing: () => true,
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

describe('sampler capture feed stats', () => {
	test('switching continuous attribution off clears the cursor the Debug page measures lag from', async () => {
		const db = openMemoryDb();
		db.prepare("UPDATE config SET value='1' WHERE key='continuous_sample_interval_seconds'").run();
		let seq = 100;
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				Response.json({ rows: [], gaps: [], next_seq: ++seq, dropped: 0, from_ms: 0, through_ms: Date.now() }),
		});
		const feed = new CaptureFeedStats();
		const sampler = startSampler({
			db,
			probe: new ProbeClient({ tcpUrl: `http://localhost:${server.port}` }),
			signal: new AbortController().signal,
			capturing: () => true,
			captureFeed: feed,
			log: new CoreLogger('error', []),
		});
		const waitFor = async (done: () => boolean) => {
			const deadline = Date.now() + 4_000;
			while (!done() && Date.now() < deadline) await Bun.sleep(10);
		};
		try {
			await waitFor(() => feed.consumer(null).cursor !== null);
			expect(feed.consumer(seq + 50).lag).toBeGreaterThan(0);

			db.prepare("UPDATE config SET value='false' WHERE key='continuous_attribution_enabled'").run();
			await waitFor(() => feed.consumer(null).cursor === null);
			expect(feed.consumer(9_000_000_000)).toEqual({ drained_at_ms: null, cursor: null, rows: null, lag: null });
		} finally {
			sampler.stop();
			server.stop(true);
			db.close();
		}
	}, 8_000);
});

describe('sampler capture gate', () => {
	test.concurrent.each(['probe pause', 'recording toggled between drains'] as const)(
		're-primes the same feed after %s without recording the pause as loss',
		async pause => {
			const db = openMemoryDb();
			db.prepare("UPDATE config SET value='1' WHERE key='continuous_sample_interval_seconds'").run();
			registerDisk(db, { device: '/dev/sda', pool: 'tank' }, 90);
			const seen: string[] = [];
			const server = Bun.serve({
				port: 0,
				fetch(req) {
					const url = new URL(req.url);
					if (url.pathname !== '/io/drain') return new Response(null, { status: 404 });
					seen.push(url.searchParams.get('head') === 'true' ? 'head' : (url.searchParams.get('since_seq') ?? '0'));
					return Response.json({
						rows: [],
						gaps: [],
						next_seq: seen.length * 10,
						dropped: 0,
						from_ms: seen.length <= 2 ? 90_000 : 114_000,
						through_ms: 90_000 + seen.length * 10_000,
						generation: 'same-feed',
					});
				},
			});
			let capturing = false;
			const feed = new CaptureFeedStats();
			const sampler = startSampler({
				db,
				probe: new ProbeClient({ tcpUrl: `http://localhost:${server.port}` }),
				signal: new AbortController().signal,
				capturing: () => capturing,
				captureFeed: feed,
				log: new CoreLogger('error', []),
			});
			const waitFor = async (done: () => boolean) => {
				const deadline = Date.now() + 4_000;
				while (!done() && Date.now() < deadline) await Bun.sleep(10);
			};
			try {
				await Bun.sleep(1_200);
				expect(seen).toEqual([]);
				const window = { from: 90, to: 130 };
				const spans = () => captureCoverage(db, 'tank', window).activity;

				capturing = true;
				await waitFor(() => spans().at(-1)?.to === 110);
				expect(seen).toEqual(['head', '10']);

				if (pause === 'probe pause') {
					capturing = false;
					await waitFor(() => feed.consumer(null).cursor === null);
					expect(feed.consumer(null).cursor).toBeNull();
				} else {
					const toggle = db.prepare(
						"UPDATE config SET value = ?, updated_at = ? WHERE key = 'continuous_attribution_enabled'",
					);
					toggle.run('false', 111);
					toggle.run('true', 112);
				}

				capturing = true;
				await waitFor(() => spans().at(-1)?.to === 130);
				expect(seen).toEqual(['head', '10', 'head', '30']);
				expect(spans()).toEqual([
					{ from: 100, to: 110 },
					{ from: 120, to: 130 },
				]);
				expect(captureLoss(db, 'tank', window)).toEqual({ activity: [], reads: [], writers: [] });
			} finally {
				sampler.stop();
				server.stop(true);
				db.close();
			}
		},
		12_000,
	);
});

describe('sampler flush retry', () => {
	const gap = { stream: 'activity', pool: 'tank', from_ms: 115_001, to_ms: 115_999 };
	const row = (at: number) => ({
		op: 'read' as const,
		kind: 'activity' as const,
		first_ms: at,
		last_ms: at,
		count: 1,
		pool: 'tank',
		dataset: 'tank/test',
		proc: { comm: 'reader', pid: 2, start: '1' },
	});
	const setup = (onFailure: (failures: number, sampler: ReturnType<typeof startSampler>) => void) => {
		const db = openMemoryDb();
		db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
		registerDisk(db, { device: '/dev/sda', pool: 'tank' }, 90);
		let failures = 0;
		let sampler: ReturnType<typeof startSampler> | undefined;
		const log = new CoreLogger('warn', [
			{
				write: line => {
					if (JSON.parse(line).msg === 'io_sessions flush failed' && sampler) onFailure(++failures, sampler);
				},
			},
		]);
		const failNext = () =>
			db.run("CREATE TEMP TRIGGER fail BEFORE UPDATE ON io_sessions BEGIN SELECT RAISE(ABORT, 'forced'); END");
		return {
			db,
			log,
			failNext,
			attach: (s: ReturnType<typeof startSampler>) => (sampler = s),
			failures: () => failures,
		};
	};
	const drainFor = (since: number, generation = 'one'): IoCaptureResult => ({
		rows: since === 10 ? [row(105_200)] : since === 20 ? [row(112_000)] : [],
		gaps: since >= 20 ? [gap] : [],
		next_seq: since + 10,
		dropped: 0,
		from_ms: 90_000,
		through_ms: (since + 100) * 1_000,
		generation,
	});
	const waitFor = async (done: () => boolean) => {
		const deadline = performance.now() + 6_500;
		while (!done() && performance.now() < deadline) await Bun.sleep(10);
	};

	const run = async (fail: boolean) => {
		const t = setup(failures => {
			if (failures === 2) t.db.run('DROP TRIGGER fail');
		});
		const seen: number[] = [];
		const probe = {
			ioDrain: async (since: number) => {
				seen.push(since);
				if (fail && since === 20) t.failNext();
				return drainFor(since);
			},
		} as unknown as ProbeClient;
		const sampler = t.attach(
			startSampler({ db: t.db, probe, signal: new AbortController().signal, capturing: () => true, log: t.log }),
		);
		try {
			await waitFor(() => seen.length >= 4);
			sampler.stop();
			const window = { from: 90, to: 140 };
			return {
				seen,
				failures: t.failures(),
				sessions: t.db.query('SELECT COUNT(*) AS n, SUM(read_count) AS reads FROM io_sessions').get(),
				coverage: captureCoverage(t.db, 'tank', window, 'one'),
				loss: captureLoss(t.db, 'tank', window),
			};
		} finally {
			t.db.close();
		}
	};

	test('a rolled-back write is retried whole before the cursor moves', async () => {
		const [control, retried] = await Promise.all([run(false), run(true)]);
		expect(retried.failures).toBe(2);
		expect({ ...retried, failures: 0 }).toEqual(control);
		expect(control.seen).toEqual([0, 10, 20, 30]);
		expect(control.sessions).toEqual({ n: 1, reads: 2 });
		expect(control.coverage.activity).toEqual([
			{ from: 100, to: 115 },
			{ from: 116, to: 130 },
		]);
		expect(control.coverage.reads).toEqual([{ from: 100, to: 130 }]);
		expect(control.loss.activity).toEqual([{ from: 115, to: 116 }]);
	}, 8_000);

	test('replacing the database drops a write still waiting to be retried', async () => {
		let replaced = false;
		const t = setup((_failures, sampler) => {
			t.db.run('DROP TRIGGER fail');
			sampler.reset();
			replaced = true;
		});
		const seen: number[] = [];
		const probe = {
			ioDrain: async (since: number) => {
				seen.push(since);
				if (!replaced && since === 20) t.failNext();
				return replaced ? { ...drainFor(since, 'two'), rows: [], gaps: [] } : drainFor(since);
			},
		} as unknown as ProbeClient;
		const sampler = t.attach(
			startSampler({ db: t.db, probe, signal: new AbortController().signal, capturing: () => true, log: t.log }),
		);
		try {
			await waitFor(() => seen.length >= 5);
			sampler.stop();
			expect(seen).toEqual([0, 10, 20, 0, 10]);
			const window = { from: 90, to: 140 };
			expect(captureCoverage(t.db, 'tank', window, 'one').activity).toEqual([{ from: 100, to: 110 }]);
			expect(captureCoverage(t.db, 'tank', window, 'two').activity).toEqual([{ from: 100, to: 110 }]);
			expect(captureLoss(t.db, 'tank', window).activity).toEqual([]);
			expect(t.db.query('SELECT SUM(read_count) AS reads FROM io_sessions').get()).toEqual({ reads: 1 });
		} finally {
			t.db.close();
		}
	}, 8_000);
});
