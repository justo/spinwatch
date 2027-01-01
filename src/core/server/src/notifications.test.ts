import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getAlert } from './db/queries/alerts';
import { ackAlert, clearAlert, openMemoryDb, raiseAlert } from './db';
import { deleteNotificationTarget, saveNotificationTarget } from './db/queries/notifications';
import {
	AlertNotifier,
	MAX_WAITING,
	NotificationError,
	postNotification,
	type NotificationMessage,
} from './notifications';
import { runAlertRules } from './poller/alerts/engine';
import type { AlertRule, RuleDraft } from './poller/alerts/types';

const URL_ = 'https://ntfy.example/secret-topic';
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const settle = () => Bun.sleep(0);

function setup(minSeverity = 'warn') {
	const db = openMemoryDb();
	saveNotificationTarget(db, { url: URL_, min_severity: minSeverity });
	const sent: (NotificationMessage & { url: string })[] = [];
	const notifier = new AlertNotifier(db, silent, async (url, message) => void sent.push({ url, ...message }));
	return { db, sent, notifier };
}

const draft = (extra?: Partial<RuleDraft>): RuleDraft => ({
	key: 'tank',
	severity: 'warn',
	title: 'tank awake',
	...extra,
});

describe('which alerts are sent (#38)', () => {
	const t0 = Math.floor(Date.now() / 1000);

	function engine(minSeverity?: string) {
		const s = setup(minSeverity);
		const pass = async (drafts: RuleDraft[], now = t0, extra: Partial<AlertRule> = {}) => {
			const rules = [{ id: 'r', evaluate: () => drafts, ...extra }];
			runAlertRules(s.db, { rules, now, onRaised: s.notifier.raised });
			await settle();
			return s.sent.length;
		};
		return { ...s, pass };
	}

	test('a raised alert is sent once, and a repeat or a changed detail is not', async () => {
		const { pass, sent } = engine();
		expect(await pass([draft({ detail: 'first' })])).toBe(1);
		expect(await pass([draft({ detail: 'first' })])).toBe(1);
		expect(await pass([draft({ detail: 'second' })])).toBe(1);
		expect(sent).toEqual([{ url: URL_, title: 'tank awake', body: 'first', severity: 'warn' }]);
	});

	test('a flap inside the clear dwell and the clear itself send nothing; a re-raise after it does', async () => {
		const { pass } = engine();
		await pass([draft()]);
		await pass([], t0 + 60);
		expect(await pass([draft()], t0 + 89)).toBe(1);
		expect(await pass([], t0 + 300)).toBe(1);
		expect(await pass([draft()], t0 + 2000)).toBe(2);
	});

	test('acknowledging sends nothing, and neither does a re-raise that keeps the acknowledgement', async () => {
		const { db, pass } = engine();
		await pass([draft()]);
		ackAlert(db, 1);
		await settle();
		await pass([], t0 + 300);
		expect(await pass([draft()], t0 + 330)).toBe(1);
	});

	test('a superseded alert is not sent', async () => {
		const { db, pass } = engine();
		raiseAlert(db, { key: 'other:1', rule: 'other', severity: 'warn', title: 'x', diskId: 1 });
		expect(await pass([draft({ diskId: 1 })], t0, { supersededBy: ['other'] })).toBe(0);
	});

	test.each([
		['info', 3],
		['warn', 2],
		['critical', 1],
	])('a minimum of %s sends %i of three severities', async (minimum, count) => {
		const { pass } = engine(minimum);
		const drafts = (['info', 'warn', 'critical'] as const).map(severity => draft({ key: severity, severity }));
		expect(await pass(drafts)).toBe(count);
	});

	test.each(['pool_health', 'drive_vanished', 'topology_change'])('skips retired %s alerts', async id => {
		const { pass } = engine('info');
		expect(await pass([draft({ severity: 'critical' })], t0, { id })).toBe(0);
	});

	test('nothing is sent without a topic URL', async () => {
		const { db, pass } = engine();
		deleteNotificationTarget(db);
		expect(await pass([draft()])).toBe(0);
	});
});

describe('delivery', () => {
	function alert(db: ReturnType<typeof openMemoryDb>, rule: string, severity: 'warn' | 'critical' = 'critical') {
		const { id } = raiseAlert(db, { key: rule, rule, severity, title: rule });
		return getAlert(db, id)!;
	}

	test('a stalled server holds one request and a bounded queue, and stop aborts it', async () => {
		const { db } = setup();
		const signals: AbortSignal[] = [];
		const dropped: string[] = [];
		const log = { ...silent, warn: (msg: string) => void dropped.push(msg) };
		const notifier = new AlertNotifier(db, log, (_url, _message, signal) => {
			signals.push(signal!);
			return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
		});
		for (let i = 0; i < MAX_WAITING + 3; i++) notifier.raised(alert(db, `r${i}`));
		expect(signals).toHaveLength(1);
		expect(dropped).toEqual(Array(2).fill('alert notification dropped; too many are waiting'));
		notifier.stop();
		await settle();
		notifier.raised(alert(db, 'late'));
		expect(signals).toHaveLength(1);
		expect(signals[0]!.aborted).toBe(true);
	});

	test('a failure is tried once, logged without the URL, and does not stop the next alert', async () => {
		const { db } = setup();
		const lines: string[] = [];
		const log = { ...silent, warn: (...args: unknown[]) => void lines.push(JSON.stringify(args)) };
		const tried: string[] = [];
		const notifier = new AlertNotifier(db, log, async (_url, { title }) => {
			tried.push(title);
			if (title === 'a') throw new NotificationError('The server answered with an error (500).');
		});
		notifier.raised(alert(db, 'a'));
		notifier.raised(alert(db, 'b'));
		await settle();
		expect(tried).toEqual(['a', 'b']);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('(500)');
		expect(lines[0]).not.toContain('secret-topic');
	});

	test('one occurrence sends once if it clears and returns while delivery is stalled', async () => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (_url, { title }) => {
			sent.push(title);
			await release.promise;
		});
		for (const key of ['sending', 'queued']) notifier.raised(alert(db, key));
		for (const key of ['sending', 'queued']) {
			expect(clearAlert(db, key)).toBe(true);
			notifier.raised(alert(db, key));
		}
		release.resolve();
		await settle();
		expect(sent).toEqual(['sending', 'queued']);
	});

	test.each(['remove', 'replace'])('old messages stay cancelled after %s and restoring the same URL', async change => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (_url, { title }) => {
			sent.push(title);
			await release.promise;
		});
		notifier.raised(alert(db, 'first'));
		for (let i = 0; i < MAX_WAITING; i++) notifier.raised(alert(db, 'old' + i));
		if (change === 'remove') deleteNotificationTarget(db);
		else saveNotificationTarget(db, { url: 'https://ntfy.example/replacement' });
		saveNotificationTarget(db, { url: URL_ });
		notifier.raised(alert(db, 'new'));
		release.resolve();
		await settle();
		expect(sent).toEqual(['first', 'new']);
	});

	test('restoring a topic before delivery resumes does not revive an old message', async () => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (_url, { title }) => {
			sent.push(title);
			await release.promise;
		});
		notifier.raised(alert(db, 'first'));
		notifier.raised(alert(db, 'waiting'));
		deleteNotificationTarget(db);
		saveNotificationTarget(db, { url: URL_ });
		release.resolve();
		await settle();
		expect(sent).toEqual(['first']);
	});

	test('turning notifications off drops what is waiting', async () => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		const notifier = new AlertNotifier(db, silent, () => (calls++, release.promise));
		notifier.raised(alert(db, 'a'));
		notifier.raised(alert(db, 'b'));
		deleteNotificationTarget(db);
		release.resolve();
		await settle();
		expect(calls).toBe(1);
	});

	test.each(['topic', 'minimum'])('rechecks the %s before sending queued alerts', async change => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (url, { title }) => {
			sent.push(`${url} ${title}`);
			await release.promise;
		});
		notifier.raised(alert(db, 'first'));
		notifier.raised(alert(db, 'waiting', 'warn'));
		const url = change === 'topic' ? 'https://ntfy.example/replacement' : URL_;
		saveNotificationTarget(db, change === 'topic' ? { url } : { min_severity: 'critical' });
		notifier.raised(alert(db, 'next'));
		release.resolve();
		await settle();
		expect(sent).toEqual([`${URL_} first`, `${url} next`]);
	});

	test.each(['acknowledged', 'cleared', 'removed'])('skips a queued alert that was %s', async change => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (_url, { title }) => {
			sent.push(title);
			await release.promise;
		});
		const drafts = ['first', 'second', 'third'].map(key => draft({ key, title: key }));
		runAlertRules(db, { rules: [{ id: 'r', evaluate: () => drafts }], onRaised: notifier.raised });
		expect(sent).toEqual(['first']);
		if (change === 'acknowledged') expect(ackAlert(db, 2)).toBe(true);
		if (change === 'cleared') expect(clearAlert(db, 'r:second')).toBe(true);
		if (change === 'removed') db.run('DELETE FROM alerts WHERE id = 2');
		release.resolve();
		await settle();
		expect(sent).toEqual(['first', 'third']);
	});

	test('a waiting alert that escalates after being acknowledged uses its current severity', async () => {
		const { db } = setup();
		const release = Promise.withResolvers<void>();
		const sent: string[] = [];
		const notifier = new AlertNotifier(db, silent, async (_url, { title, severity }) => {
			sent.push(`${title} ${severity}`);
			await release.promise;
		});
		const pass = (severity: 'warn' | 'critical') => {
			const drafts = ['first', 'second'].map(key => draft({ key, title: key, severity }));
			runAlertRules(db, { rules: [{ id: 'r', evaluate: () => drafts }], onRaised: notifier.raised });
		};
		pass('warn');
		ackAlert(db, 2);
		pass('critical');
		release.resolve();
		await settle();
		expect(sent).toEqual(['first warn', 'second critical']);
	});

	test('a database error never reaches the caller', () => {
		const { db, notifier } = setup();
		const pending = alert(db, 'a');
		db.close();
		expect(() => notifier.raised(pending)).not.toThrow();
	});
});

describe('the request, against a local server', () => {
	let server: ReturnType<typeof Bun.serve>;
	let requests: { path: string; method: string; headers: Headers; body: string }[];
	let respond: () => Response;

	beforeEach(() => {
		requests = [];
		respond = () => new Response('ok');
		server = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			async fetch(req) {
				requests.push({
					path: new URL(req.url).pathname,
					method: req.method,
					headers: req.headers,
					body: await req.text(),
				});
				return respond();
			},
		});
	});
	afterEach(() => server.stop(true));

	const send = (extra?: Partial<NotificationMessage>, host = `127.0.0.1:${server.port}`) =>
		postNotification(`http://${host}/secret-topic`, { title: 'Pool awake', body: 'tank', severity: 'warn', ...extra });
	const failure = (p: Promise<void>) =>
		p.then(
			() => {
				throw new Error('expected a failure');
			},
			(e: unknown) => {
				expect(e).toBeInstanceOf(NotificationError);
				expect((e as Error).message).not.toContain('secret');
				return (e as Error).message;
			},
		);

	test('is a plain-text POST with a title and a priority', async () => {
		await send();
		expect(requests).toHaveLength(1);
		const { method, path, headers, body } = requests[0]!;
		expect([method, path, body]).toEqual(['POST', '/secret-topic', 'tank']);
		expect(headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(headers.get('title')).toBe('Pool awake');
		expect(headers.get('priority')).toBe('3');
		await send({ severity: 'critical' });
		await send({ severity: 'info' });
		expect(requests.slice(1).map(r => r.headers.get('priority'))).toEqual(['5', '2']);
	});

	test('a login in the URL is sent as basic auth', async () => {
		await send({}, `reader:demo@127.0.0.1:${server.port}`);
		expect(requests[0]!.headers.get('authorization')).toBe(`Basic ${btoa('reader:demo')}`);
		await send({}, `reader:p%40s%2Fs%5C%3A%23%3F100%25@127.0.0.1:${server.port}`);
		expect(requests[1]!.headers.get('authorization')).toBe(`Basic ${btoa('reader:p@s/s\\:#?100%')}`);
	});

	test('a title with line breaks or non-ASCII text still goes out', async () => {
		await send({ title: 'one\r\nX-Injected: two' });
		await send({ title: 'Büro 池' });
		expect(requests[0]!.headers.get('title')).toBe('one X-Injected: two');
		expect(requests[0]!.headers.get('x-injected')).toBeNull();
		const encoded = /^=\?UTF-8\?B\?(.+)\?=$/.exec(requests[1]!.headers.get('title')!)![1]!;
		expect(Buffer.from(encoded, 'base64').toString()).toBe('Büro 池');
	});

	test('long text is cut on a character boundary inside the ntfy limits', async () => {
		await send({ title: '池'.repeat(2000), body: 'a' + '池'.repeat(3000) });
		const { headers, body } = requests[0]!;
		expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
		expect(body).toMatch(/^a池+…$/);
		expect(headers.get('title')!.length).toBeLessThan(1000);
	});

	test('a redirect is refused rather than followed', async () => {
		respond = () => new Response(null, { status: 302, headers: { Location: '/secret-elsewhere' } });
		expect(await failure(send())).toContain('redirected');
		expect(requests).toHaveLength(1);
	});

	test.each([
		[403, 'refused access (403)'],
		[404, 'nothing at this URL (404)'],
		[429, 'limiting how often'],
		[500, 'error (500)'],
	])('a %i is explained without repeating the response body', async (status, text) => {
		respond = () => new Response('secret-topic is not yours', { status });
		expect(await failure(send())).toContain(text);
		expect(requests).toHaveLength(1);
	});

	test('an endless response body is not read', async () => {
		respond = () =>
			new Response(
				new ReadableStream({
					async pull(c) {
						await Bun.sleep(1);
						c.enqueue(new Uint8Array(1024));
					},
				}),
			);
		await send();
	});

	test('connection failures name the cause, not the URL', async () => {
		const port = server.port;
		await server.stop(true);
		expect(await failure(send({}, `127.0.0.1:${port}`))).toContain('refused the connection');

		const garbage = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: { data: s => void s.write('not http\r\n\r\n') },
		});
		try {
			expect(await failure(send({}, `127.0.0.1:${garbage.port}`))).toBe(
				'The server could not be reached (Malformed_HTTP_Response).',
			);
		} finally {
			garbage.stop(true);
		}
	});

	test('an abort ends a request the server never answers', async () => {
		const mute = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
		try {
			const pending = (signal: AbortSignal) =>
				postNotification(
					`http://127.0.0.1:${mute.port}/secret-topic`,
					{ title: 't', body: 'b', severity: 'warn' },
					signal,
				);
			expect(await failure(pending(AbortSignal.timeout(30)))).toContain('did not answer');
			await failure(pending(AbortSignal.abort()));
		} finally {
			mute.stop(true);
		}
	});
});
