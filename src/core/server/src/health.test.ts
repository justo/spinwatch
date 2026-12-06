import { describe, test, expect } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { openMemoryDb } from './db';
import { upsertConfig } from './db/queries/config';
import { EventStream } from './stream';
import { healthHandler, pollerIsHealthy } from './health';
import { startPoller, STARTUP_GRACE_MS, STEP_MARGIN_MS, type PollerHealth } from './poller/loop';
import { trackProbeRequests } from './poller/loop/util';
import { DEFAULT_REQUEST_TIMEOUT_MS, type ProbeClient } from './poller/probe-client';
import { getDaemonStatus } from './db/queries/daemon';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

type Switches = { down: boolean; hangInfo: boolean; hangDrives?: boolean; stepMs?: number };

function fakeProbe(sw: Switches = { down: false, hangInfo: false }): ProbeClient {
	const guard = async <T>(value: T): Promise<T> => {
		if (sw.stepMs) await wait(sw.stepMs);
		if (sw.down) throw new Error('connect ENOENT probe.sock');
		return value;
	};
	return {
		describe: () => 'fake',
		requestTimeoutMs: () => (sw.stepMs ? 150 : DEFAULT_REQUEST_TIMEOUT_MS),
		drives: () => (sw.hangDrives ? new Promise(() => {}) : guard([])),
		health: () => guard(undefined),
		info: () => (sw.hangInfo ? new Promise(() => {}) : guard({ watch_paths: [], monitored_devices: [] })),
		eventsQuery: () => guard([]),
		sleep: () => guard(undefined),
	} as unknown as ProbeClient;
}

function runningPoller(
	over: { ping?: string; override?: number; sw?: Switches; margin?: number; prepare?: (db: Database) => void } = {},
) {
	const db = openMemoryDb();
	if (over.ping) upsertConfig(db, { ping_interval_seconds: over.ping });
	over.prepare?.(db);
	const handle = startPoller({
		db,
		stream: new EventStream(),
		probe: fakeProbe(over.sw),
		log: silent,
		intervalOverrideSeconds: over.override,
		stepMarginMs: over.margin,
	});
	return { db, handle };
}

const NOW = 1_000_000_000_000;
const snapshot = (over: Partial<PollerHealth> = {}): PollerHealth => ({
	lastBeatAt: NOW - 1_000,
	writeFailing: false,
	staleAfterMs: 15_000,
	progressDueAt: NOW + 60_000,
	...over,
});

describe('pollerIsHealthy', () => {
	test('a fresh heartbeat and progress inside its deadline is healthy', () => {
		expect(pollerIsHealthy(snapshot(), NOW)).toBe(true);
	});

	test('a beat exactly the stale window old is already unhealthy', () => {
		expect(pollerIsHealthy(snapshot({ lastBeatAt: NOW - 15_000 }), NOW)).toBe(false);
		expect(pollerIsHealthy(snapshot({ lastBeatAt: NOW - 14_999 }), NOW)).toBe(true);
	});

	test('a failed database write is unhealthy even with a recent beat', () => {
		expect(pollerIsHealthy(snapshot({ writeFailing: true }), NOW)).toBe(false);
	});

	test('progress overdue is unhealthy even while the heartbeat is fresh', () => {
		expect(pollerIsHealthy(snapshot({ progressDueAt: NOW }), NOW)).toBe(false);
		expect(pollerIsHealthy(snapshot({ progressDueAt: NOW + 1 }), NOW)).toBe(true);
	});

	test('before the first beat only the progress deadline applies', () => {
		expect(pollerIsHealthy(snapshot({ lastBeatAt: null }), NOW)).toBe(true);
		expect(pollerIsHealthy(snapshot({ lastBeatAt: null, progressDueAt: NOW - 1 }), NOW)).toBe(false);
	});
});

describe('GET /health', () => {
	const appFor = (poller: { health: () => PollerHealth } | null) =>
		new Hono().get(
			'/health',
			healthHandler(() => poller),
		);
	const live = (over: Partial<PollerHealth> = {}) =>
		snapshot({ lastBeatAt: performance.now(), progressDueAt: performance.now() + 60_000, ...over });

	test('200 ok with a fresh heartbeat', async () => {
		const res = await appFor({ health: () => live() }).request('/health');
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('ok');
	});

	test('503 with no detail in the body when the heartbeat is stale', async () => {
		const res = await appFor({ health: () => live({ lastBeatAt: performance.now() - 3_600_000 }) }).request('/health');
		expect(res.status).toBe(503);
		expect(await res.text()).toBe('unhealthy');
	});

	test('503 when progress is overdue', async () => {
		const res = await appFor({ health: () => live({ progressDueAt: performance.now() - 1 }) }).request('/health');
		expect(res.status).toBe(503);
	});

	test('200 while booting, before the first beat', async () => {
		const res = await appFor({ health: () => live({ lastBeatAt: null }) }).request('/health');
		expect(res.status).toBe(200);
	});

	test('200 with no poller: no probe configured is read-only mode, not a fault', async () => {
		expect((await appFor(null).request('/health')).status).toBe(200);
	});
});

describe('health of a running poller', () => {
	test('beats once started, and fails when the heartbeat cannot be written', async () => {
		const { handle } = runningPoller({ ping: '1', override: 1 });
		await handle.started;
		const live = handle.health();
		expect(live.lastBeatAt).not.toBeNull();
		expect(live.writeFailing).toBe(false);
		expect(pollerIsHealthy(live)).toBe(true);
		await handle.stop();
	});

	test('a heartbeat that cannot be written is unhealthy, and recovers on the next beat', async () => {
		const { db, handle } = runningPoller({ ping: '1', override: 1 });
		await handle.started;

		db.exec(`CREATE TRIGGER fail_ins BEFORE INSERT ON daemon_status BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		db.exec(`CREATE TRIGGER fail_upd BEFORE UPDATE ON daemon_status BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		await wait(1_300);
		expect(handle.health().writeFailing).toBe(true);
		expect(pollerIsHealthy(handle.health())).toBe(false);
		const failedAt = handle.health().lastBeatAt;

		db.exec('DROP TRIGGER fail_ins');
		db.exec('DROP TRIGGER fail_upd');
		await wait(1_300);
		const recovered = handle.health();
		expect(recovered.writeFailing).toBe(false);
		expect(recovered.lastBeatAt).toBeGreaterThan(failedAt ?? 0);
		expect(pollerIsHealthy(recovered)).toBe(true);
		await handle.stop();
	});
});

describe('heartbeat staleness follows the ping interval, not the poll interval', () => {
	test('default ping with a 1s poll override is three 5s beats', async () => {
		const { handle } = runningPoller({ override: 1 });
		await handle.started;
		expect(handle.health().staleAfterMs).toBe(15_000);
		await handle.stop();
	});

	test('a 1s ping gives a 3s window', async () => {
		const { handle } = runningPoller({ ping: '1', override: 1 });
		await handle.started;
		expect(handle.health().staleAfterMs).toBe(3_000);
		await handle.stop();
	});

	test('a daily poll interval still leaves the window at three beats, with progress due after the poll plus its budget', async () => {
		const { handle } = runningPoller({ override: 86_400 });
		await handle.started;
		const h = handle.health();
		expect(h.staleAfterMs).toBe(15_000);
		expect(pollerIsHealthy({ ...h, lastBeatAt: performance.now() - 16_000 })).toBe(false);
		const dueIn = h.progressDueAt - performance.now();
		expect(dueIn).toBeLessThanOrEqual(86_400_000 + DEFAULT_REQUEST_TIMEOUT_MS + STEP_MARGIN_MS);
		expect(dueIn).toBeGreaterThan(86_400_000);
		await handle.stop();
	});
});

describe('progress deadline', () => {
	test('a tick that hangs leaves progress due at its deadline while the heartbeat keeps beating, then unhealthy', async () => {
		const sw = { down: false, hangInfo: false };
		const { handle } = runningPoller({ ping: '1', override: 1, sw });
		await handle.started;
		expect(pollerIsHealthy(handle.health())).toBe(true);

		sw.hangInfo = true;
		await wait(1_400);
		const stalled = handle.health();
		await wait(1_200);
		const later = handle.health();

		expect(later.progressDueAt).toBe(stalled.progressDueAt);
		expect(later.lastBeatAt).toBeGreaterThan(stalled.lastBeatAt ?? 0);
		expect(stalled.progressDueAt - performance.now()).toBeLessThanOrEqual(DEFAULT_REQUEST_TIMEOUT_MS + STEP_MARGIN_MS);
		expect(pollerIsHealthy(later)).toBe(true);

		const deadline = later.progressDueAt;
		expect(pollerIsHealthy({ ...later, lastBeatAt: deadline - 1 }, deadline - 1)).toBe(true);
		expect(pollerIsHealthy({ ...later, lastBeatAt: deadline }, deadline)).toBe(false);
		await handle.stop();
	});

	test('completed ticks keep moving the deadline forward', async () => {
		const { handle } = runningPoller({ ping: '1', override: 1 });
		await handle.started;
		const first = handle.health().progressDueAt;
		await wait(1_400);
		expect(handle.health().progressDueAt).toBeGreaterThan(first);
		await handle.stop();
	});

	test('a failing tick still counts as progress', async () => {
		const sw = { down: false, hangInfo: false };
		const { handle } = runningPoller({ ping: '1', override: 1, sw });
		await handle.started;
		const first = handle.health().progressDueAt;
		sw.down = true;
		await wait(1_400);
		expect(handle.health().progressDueAt).toBeGreaterThan(first);
		await handle.stop();
	});
});

describe('probe availability does not decide health', () => {
	test('a probe unreachable from boot stays healthy while startup retries complete', async () => {
		const sw = { down: true, hangInfo: false };
		const { handle } = runningPoller({ ping: '1', override: 1, sw });
		await wait(300);

		const first = handle.health();
		expect(first.writeFailing).toBe(false);
		expect(pollerIsHealthy(first)).toBe(true);
		expect(first.progressDueAt - performance.now()).toBeLessThan(STARTUP_GRACE_MS);

		await wait(1_200);
		const second = handle.health();
		expect(second.progressDueAt).toBeGreaterThan(first.progressDueAt);
		expect(pollerIsHealthy(second)).toBe(true);
		await handle.stop();
	});

	test('a boot that never completes an attempt turns unhealthy once the grace runs out', async () => {
		const sw = { down: false, hangInfo: false };
		const probe = { ...fakeProbe(sw), health: () => new Promise(() => {}) } as unknown as ProbeClient;
		const handle = startPoller({ db: openMemoryDb(), stream: new EventStream(), probe, log: silent });
		await wait(100);
		const h = handle.health();
		expect(pollerIsHealthy(h)).toBe(true);
		expect(pollerIsHealthy(h, h.progressDueAt + 1)).toBe(false);
		expect(h.progressDueAt - performance.now()).toBeLessThanOrEqual(STARTUP_GRACE_MS);
		await handle.stop();
	});

	test('a probe that goes away after startup stays healthy: beats and attempts continue', async () => {
		const sw = { down: false, hangInfo: false };
		const { handle } = runningPoller({ ping: '1', override: 1, sw });
		await handle.started;
		const before = handle.health();

		sw.down = true;
		await wait(2_400);
		const during = handle.health();
		expect(during.lastBeatAt).toBeGreaterThan(before.lastBeatAt ?? 0);
		expect(during.progressDueAt).toBeGreaterThan(before.progressDueAt);
		expect(during.writeFailing).toBe(false);
		expect(pollerIsHealthy(during)).toBe(true);
		await handle.stop();
	});
});

describe('database writes at startup', () => {
	test('a read-only database with the probe unreachable is unhealthy at once, not after the grace', async () => {
		const sw = { down: true, hangInfo: false };
		const { handle } = runningPoller({ ping: '1', override: 1, sw, prepare: db => db.exec('PRAGMA query_only = ON') });
		await wait(300);
		const h = handle.health();
		expect(h.writeFailing).toBe(true);
		expect(pollerIsHealthy(h)).toBe(false);
		await handle.stop();
	});

	test('the check recovers on the next beat once writes work again', async () => {
		const sw = { down: true, hangInfo: false };
		const { db, handle } = runningPoller({
			ping: '1',
			override: 1,
			sw,
			prepare: db => db.exec('PRAGMA query_only = ON'),
		});
		await wait(300);
		expect(pollerIsHealthy(handle.health())).toBe(false);
		db.exec('PRAGMA query_only = OFF');
		await wait(1_300);
		expect(handle.health().writeFailing).toBe(false);
		expect(pollerIsHealthy(handle.health())).toBe(true);
		await handle.stop();
	});

	test('the check leaves daemon_status alone, so the daemon does not read as online with the probe down', async () => {
		const sw = { down: true, hangInfo: false };
		const { db, handle } = runningPoller({ ping: '1', override: 1, sw });
		await wait(300);
		expect(getDaemonStatus(db).last_seen_at).toBeNull();
		expect(pollerIsHealthy(handle.health())).toBe(true);
		await handle.stop();
	});
});

describe('progress through a tick', () => {
	test('many slow requests that each finish inside the step budget keep health up past the whole-tick time', async () => {
		const sw = { down: false, hangInfo: false, stepMs: 200 };
		const { handle } = runningPoller({ ping: '1', override: 60, sw, margin: 200 });
		const began = performance.now();
		let sampled = 0;
		while (performance.now() - began < 1_500) {
			expect(pollerIsHealthy(handle.health())).toBe(true);
			sampled++;
			await wait(50);
		}
		expect(sampled).toBeGreaterThan(10);
		await handle.started;
		expect(performance.now() - began).toBeGreaterThan(700);
		await handle.stop();
	});

	test('a request that never answers goes unhealthy once its step budget passes', async () => {
		const sw = { down: false, hangInfo: false, hangDrives: true, stepMs: 50 };
		const { handle } = runningPoller({ ping: '1', override: 60, sw, margin: 200 });
		await wait(150);
		expect(pollerIsHealthy(handle.health())).toBe(true);
		await wait(800);
		const h = handle.health();
		expect(h.writeFailing).toBe(false);
		expect(pollerIsHealthy(h)).toBe(false);
		await handle.stop();
	});

	test('requests made outside a tick do not renew the deadline', async () => {
		let steps = 0;
		let inTick = false;
		const probe = trackProbeRequests(
			{ drives: async () => [], describe: () => 'fake' },
			() => inTick,
			() => steps++,
		);
		await probe.drives();
		expect(steps).toBe(0);
		inTick = true;
		await probe.drives();
		expect(steps).toBe(2);
		expect(probe.describe()).toBe('fake');
	});
});

describe('wall-clock steps do not move health', () => {
	test('a three-day jump forward or back leaves a running poller healthy', async () => {
		const { handle } = runningPoller({ ping: '1', override: 1 });
		await handle.started;
		const realNow = Date.now;
		try {
			for (const jump of [3 * 86_400_000, -3 * 86_400_000]) {
				Date.now = () => realNow() + jump;
				expect(pollerIsHealthy(handle.health())).toBe(true);
				await wait(1_300);
				expect(pollerIsHealthy(handle.health())).toBe(true);
			}
		} finally {
			Date.now = realNow;
		}
		await handle.stop();
	});
});
