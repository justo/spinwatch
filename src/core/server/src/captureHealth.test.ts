import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { CaptureDrainSummary, CaptureHealthEvent } from '@spinwatch/shared';
import { openMemoryDb } from './db';
import { CaptureFeedStats, CaptureHealthHub } from './captureHealth';
import type { IoHealth, ProbeClient } from './poller/probe-client';
import { debugRoutes } from './routes/api/debug';

const POLL_MS = 10;

function summary(seq: number, nextSeq = 1_000 + seq): CaptureDrainSummary {
	return {
		seq,
		at_ms: seq * 1_000,
		duration_us: 900,
		hook_calls: { read: 40 },
		streams: { activity: { rows: 3, capacity: 16384 } },
		drops: {},
		writers: { state: 'on' },
		feed: { next_seq: nextSeq, dropped: 0, waiting: 2 },
	};
}

// A probe whose ring grows by one summary per call.
function fakeProbe(opts: { fail?: () => boolean } = {}) {
	const calls: number[] = [];
	let ring = [summary(1), summary(2)];
	const probe = {
		ioHealth: async (since: number): Promise<IoHealth> => {
			calls.push(since);
			if (opts.fail?.()) throw new Error('probe /io/health: connect ECONNREFUSED');
			const health: IoHealth = {
				state: 'active',
				hooks: [{ hook: 'read', state: 'attached' }],
				summaries: ring.filter(s => s.seq > since),
				next_seq: ring.at(-1)!.seq,
				reset: since === 0,
			};
			ring = [...ring, summary(ring.length + 1)];
			return health;
		},
	};
	return { probe: probe as unknown as ProbeClient, calls };
}

function collect(hub: CaptureHealthHub) {
	const events: CaptureHealthEvent[] = [];
	const unsub = hub.subscribe((name, data) => {
		if (name === 'health') events.push(data as CaptureHealthEvent);
	});
	return { events, unsub };
}

describe('CaptureHealthHub', () => {
	test('polls nothing until someone subscribes, and stops when the last one leaves', async () => {
		const { probe, calls } = fakeProbe();
		const hub = new CaptureHealthHub(probe, new CaptureFeedStats(), POLL_MS);
		await Bun.sleep(POLL_MS * 5);
		expect(calls).toEqual([]);

		const a = collect(hub);
		const b = collect(hub);
		await Bun.sleep(POLL_MS * 4);
		expect(calls.length).toBeGreaterThanOrEqual(2);
		a.unsub();
		const stillPolling = calls.length;
		await Bun.sleep(POLL_MS * 4);
		expect(calls.length).toBeGreaterThan(stillPolling);
		b.unsub();
		const stopped = calls.length;
		await Bun.sleep(POLL_MS * 5);
		expect(calls.length).toBe(stopped);
		expect(hub.subscribers).toBe(0);
	});

	test('sends the backlog on connect, then only new summaries', async () => {
		const { probe, calls } = fakeProbe();
		const feed = new CaptureFeedStats();
		feed.record(1_001, 7, 5_000);
		const hub = new CaptureHealthHub(probe, feed, POLL_MS);
		const first = collect(hub);
		await Bun.sleep(POLL_MS * 3);

		const [backlog, next] = first.events;
		expect(backlog).toMatchObject({ reset: true, state: 'active', hooks: [{ hook: 'read', state: 'attached' }] });
		expect(backlog!.summaries.map(s => s.seq)).toEqual([1, 2]);
		expect(backlog!.core).toEqual({ drained_at_ms: 5_000, cursor: 1_001, rows: 7, lag: 1 });
		expect(next!.reset).toBe(false);
		expect(next!.summaries.map(s => s.seq)).toEqual([3]);
		expect(next!.core.lag).toBe(2);
		expect(calls.slice(0, 2)).toEqual([0, 2]);

		const late = collect(hub);
		expect(late.events).toHaveLength(1);
		expect(late.events[0]!.reset).toBe(true);
		expect(late.events[0]!.summaries.map(s => s.seq)).toEqual(
			first.events.flatMap(e => e.summaries.map(s => s.seq)).filter((s, i, all) => all.indexOf(s) === i),
		);
		first.unsub();
		late.unsub();
	});

	test('reports an unreachable probe instead of going silent', async () => {
		let down = true;
		const { probe } = fakeProbe({ fail: () => down });
		const hub = new CaptureHealthHub(probe, new CaptureFeedStats(), POLL_MS);
		const sub = collect(hub);
		await Bun.sleep(POLL_MS * 3);
		expect(sub.events[0]).toMatchObject({ reset: true, state: 'unreachable', hooks: [], summaries: [] });
		expect(sub.events[0]!.reason).toContain('ECONNREFUSED');
		expect(sub.events[0]!.core).toEqual({ drained_at_ms: null, cursor: null, rows: null, lag: null });
		expect(sub.events.length).toBeGreaterThan(1);
		down = false;
		await Bun.sleep(POLL_MS * 3);
		expect(sub.events.find(e => e.state === 'active')?.summaries.length).toBeGreaterThan(0);
		sub.unsub();

		const none = collect(new CaptureHealthHub(null, new CaptureFeedStats(), POLL_MS));
		await Bun.sleep(POLL_MS);
		expect(none.events[0]).toMatchObject({ state: 'unreachable', reason: 'no probe configured' });
		none.unsub();
	});

	test('a subscriber that throws does not stop polling', async () => {
		const { probe, calls } = fakeProbe();
		const hub = new CaptureHealthHub(probe, new CaptureFeedStats(), POLL_MS);
		const unsub = hub.subscribe(() => {
			throw new Error('closed stream');
		});
		await Bun.sleep(POLL_MS * 5);
		expect(calls.length).toBeGreaterThan(2);
		unsub();
	});
});

describe('GET /api/debug/capture', () => {
	test('streams health events and unsubscribes when the client leaves', async () => {
		const { probe } = fakeProbe();
		const hub = new CaptureHealthHub(probe, new CaptureFeedStats(), POLL_MS);
		const app = new Hono();
		app.route('/api', debugRoutes(openMemoryDb(), hub));
		const ac = new AbortController();
		const res = await app.fetch(new Request('http://localhost/api/debug/capture', { signal: ac.signal }));
		expect(res.headers.get('content-type')).toBe('text/event-stream');
		const reader = res.body!.getReader();
		const { value } = await reader.read();
		const text = new TextDecoder().decode(value);
		expect(text.startsWith('event: health\ndata: ')).toBe(true);
		expect(JSON.parse(text.slice('event: health\ndata: '.length)).summaries).toHaveLength(2);
		expect(hub.subscribers).toBe(1);
		ac.abort();
		await reader.cancel().catch(() => {});
		expect(hub.subscribers).toBe(0);
	});
});
