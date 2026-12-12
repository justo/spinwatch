import { describe, expect, test } from 'bun:test';
import { CaptureFeedStats } from '../captureHealth';
import { openMemoryDb, registerDisk } from '../db';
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
					seen.push(url.searchParams.get('since_seq') ?? '0');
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
				expect(seen).toEqual(['0', '10']);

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
				expect(seen).toEqual(['0', '10', '0', '30']);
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
