import { describe, test, expect, afterEach } from 'bun:test';
import { ProbeClient } from './probe-client';

// Against a real HTTP server, not a mocked fetch: the four helpers share one
// private `request`, so what needs pinning is the wire shape each still sends.

type Seen = { method: string; path: string; body: string; headers: Headers };

let server: ReturnType<typeof Bun.serve> | null = null;

afterEach(() => {
	server?.stop(true);
	server = null;
});

function serve(handler: (req: Request, seen: Seen) => Response | Promise<Response>) {
	const seen: Seen[] = [];
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const record: Seen = {
				method: req.method,
				path: url.pathname + url.search,
				body: await req.text(),
				headers: req.headers,
			};
			seen.push(record);
			return handler(req, record);
		},
	});
	return { url: `http://localhost:${server.port}`, seen };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

describe('reads', () => {
	test('requests only the cursor when priming and keeps zero as a full drain', async () => {
		const { url, seen } = serve(() => json({ rows: [], gaps: [], next_seq: 42 }));
		const probe = new ProbeClient({ tcpUrl: url });
		const head = await probe.ioDrain(0, undefined, true);
		await probe.ioDrain(head.next_seq);
		await probe.ioDrain(0);
		expect(seen.map(req => req.path)).toEqual([
			'/io/drain?since_seq=0&head=true',
			'/io/drain?since_seq=42',
			'/io/drain?since_seq=0',
		]);
	});

	test('parses a JSON object body', async () => {
		const { url } = serve(() => json({ monitored_devices: ['/dev/sda'] }));

		const info = await new ProbeClient({ tcpUrl: url }).info();

		expect(info.monitored_devices).toEqual(['/dev/sda']);
	});

	test('normalises a null list to an empty array', async () => {
		// Go marshals a nil slice as `null`, so every list endpoint can answer null
		// on a zero-match query — the declared T[] return type would otherwise lie.
		const { url } = serve(() => json(null));

		expect(await new ProbeClient({ tcpUrl: url }).drives()).toEqual([]);
	});

	test('carries the EPC freshness bound on /drives, and omits it when unset', async () => {
		// The probe keeps no copy of the setting (#238), so it has to ride on the
		// request or a change would need a probe restart to take effect.
		const { url, seen } = serve(() => json([]));

		await new ProbeClient({ tcpUrl: url }).drives(undefined, 21600);
		await new ProbeClient({ tcpUrl: url }).drives();

		expect(seen[0]!.path).toBe('/drives?epc_max_age=21600');
		expect(seen[1]!.path).toBe('/drives');
	});

	test('names switched-off pools on /drives (#143)', async () => {
		const { url, seen } = serve(() => json([]));

		await new ProbeClient({ tcpUrl: url }).drives(undefined, 60, ['pool2', 'boot-pool']);

		expect(seen[0]!.path).toBe('/drives?epc_max_age=60&exclude_pools=pool2%2Cboot-pool');
	});

	test('tolerates the empty body /health returns', async () => {
		// A bare 200 with no body since #88. Parsing it as JSON would throw and
		// turn a healthy probe into an unreachable one.
		const { url } = serve(() => new Response(null, { status: 200 }));

		expect(new ProbeClient({ tcpUrl: url }).health()).resolves.toBeUndefined();
	});

	test('sends query parameters', async () => {
		const { url, seen } = serve(() => json([]));

		await new ProbeClient({ tcpUrl: url }).drives(undefined, 3600, ['tank', 'pool2']);

		expect(seen[0]?.path).toBe('/drives?epc_max_age=3600&exclude_pools=tank%2Cpool2');
	});
});

describe('writes', () => {
	test('sleep is a POST carrying its device as a query parameter', async () => {
		const { url, seen } = serve(() => new Response(null, { status: 204 }));

		await new ProbeClient({ tcpUrl: url }).sleep('/dev/sdb');

		expect(seen[0]).toMatchObject({ method: 'POST', path: '/sleep?device=%2Fdev%2Fsdb', body: '' });
	});

	test('the credential is a PUT with a JSON body', async () => {
		const { url, seen } = serve(() => new Response(null, { status: 204 }));

		await new ProbeClient({ tcpUrl: url }).putPlatformCredential({
			host: 'mynas',
			username: 'spinwatch',
			api_key: '1-secret',
			tls_skip_verify: true,
			auth_mechanism: 'auto',
		});

		expect(seen[0]?.method).toBe('PUT');
		expect(seen[0]?.headers.get('content-type')).toBe('application/json');
		expect(JSON.parse(seen[0]!.body)).toEqual({
			host: 'mynas',
			username: 'spinwatch',
			api_key: '1-secret',
			tls_skip_verify: true,
			auth_mechanism: 'auto',
		});
	});

	test('the key rides in the body, never in the URL', async () => {
		// A query parameter would land in every access log between here and the
		// probe.
		const { url, seen } = serve(() => new Response(null, { status: 204 }));

		await new ProbeClient({ tcpUrl: url }).putPlatformCredential({
			host: 'mynas',
			username: 'spinwatch',
			api_key: '1-secret',
			tls_skip_verify: true,
			auth_mechanism: 'auto',
		});

		expect(seen[0]?.path).toBe('/platform/credential');
	});
});

describe('the TCP API key', () => {
	test('is sent on every method when configured', async () => {
		const { url, seen } = serve(() => json({ monitored_devices: [] }));
		const probe = new ProbeClient({ tcpUrl: url, apiKey: 'probe-token' });

		await probe.info();
		await probe.health();
		await probe.sleep('/dev/sdb');
		await probe.putPlatformCredential({
			host: 'h',
			username: 'u',
			api_key: 'k',
			tls_skip_verify: true,
			auth_mechanism: 'auto',
		});

		expect(seen).toHaveLength(4);
		for (const req of seen) expect(req.headers.get('x-api-key')).toBe('probe-token');
	});

	test('is absent when none is configured', async () => {
		const { url, seen } = serve(() => json({ monitored_devices: [] }));

		await new ProbeClient({ tcpUrl: url }).info();

		expect(seen[0]?.headers.get('x-api-key')).toBeNull();
	});
});

describe('failures', () => {
	test('a non-2xx names the endpoint, the status and the probe’s own message', async () => {
		const { url } = serve(() => new Response('username is required', { status: 400 }));

		expect(
			new ProbeClient({ tcpUrl: url }).putPlatformCredential({
				host: 'mynas',
				username: '',
				api_key: '1-secret',
				tls_skip_verify: true,
				auth_mechanism: 'auto',
			}),
		).rejects.toThrow('probe /platform/credential: status 400: username is required');
	});

	test('an error carries the response, never the request that carried the key', async () => {
		const { url } = serve(() => new Response('this probe has no platform transport', { status: 503 }));

		const err = await new ProbeClient({ tcpUrl: url })
			.putPlatformCredential({
				host: 'mynas',
				username: 'spinwatch',
				api_key: '1-supersecret',
				tls_skip_verify: true,
				auth_mechanism: 'auto',
			})
			.catch((e: Error) => e);

		expect(String(err)).not.toContain('1-supersecret');
	});

	test('a probe predating /zfs/snapshots reads as no snapshots; any other failure still throws', async () => {
		const { url } = serve(() => new Response('404 page not found', { status: 404 }));
		expect(await new ProbeClient({ tcpUrl: url }).zfsSnapshots(1700000000, 30, 'tank')).toEqual([]);
		server?.stop(true);
		const busy = serve(() => new Response('discovery pending', { status: 503 }));
		expect(new ProbeClient({ tcpUrl: busy.url }).zfsSnapshots(1700000000, 30, 'tank')).rejects.toThrow('status 503');
	});

	test('asks TXG outcomes for one pool, and a probe predating it knows nothing', async () => {
		let asked = '';
		const outcomes = { pool: 'tank', written: [], idle: [41] };
		const { url } = serve(req => {
			asked = new URL(req.url).pathname + new URL(req.url).search;
			return json(outcomes);
		});
		const syncs = [
			{ txg: 41, mono_us: 5_000_123 },
			{ txg: 42, mono_us: 10_000_456 },
		];
		expect(await new ProbeClient({ tcpUrl: url }).zfsTxgOutcomes('tank', syncs)).toEqual(outcomes);
		expect(asked).toBe('/zfs/txgs/outcomes?pool=tank&syncs=41%3A5000123%2C42%3A10000456');
		server?.stop(true);
		const old = serve(() => new Response('404 page not found', { status: 404 }));
		expect(await new ProbeClient({ tcpUrl: old.url }).zfsTxgOutcomes('tank', syncs)).toBeNull();
		server?.stop(true);
		const busy = serve(() => new Response('discovery pending', { status: 503 }));
		expect(new ProbeClient({ tcpUrl: busy.url }).zfsTxgOutcomes('tank', syncs)).rejects.toThrow('status 503');
	});

	test('a slow endpoint aborts on the client timeout', async () => {
		const { url } = serve(async () => {
			await Bun.sleep(200);
			return json([]);
		});

		expect(new ProbeClient({ tcpUrl: url, timeoutMs: 20 }).drives()).rejects.toThrow();
	});

	test("the caller's own signal cancels the request", async () => {
		const { url } = serve(async () => {
			await Bun.sleep(200);
			return json([]);
		});
		const ac = new AbortController();

		const pending = new ProbeClient({ tcpUrl: url }).drives(ac.signal);
		ac.abort();

		expect(pending).rejects.toThrow();
	});
});

describe('cancellation', () => {
	test('a long-lived caller signal keeps no listener per request', async () => {
		let fail = false;
		const { url } = serve(() => (fail ? new Response('busy', { status: 503 }) : json({ monitored_devices: [] })));
		const signal = new AbortController().signal;
		const live = new Set<unknown>();
		const add = signal.addEventListener.bind(signal);
		const remove = signal.removeEventListener.bind(signal);
		signal.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
			if (type === 'abort') live.add(fn);
			add(type, fn, opts);
		}) as typeof signal.addEventListener;
		signal.removeEventListener = ((type: string, fn: EventListener) => {
			if (type === 'abort') live.delete(fn);
			remove(type, fn);
		}) as typeof signal.removeEventListener;

		const client = new ProbeClient({ tcpUrl: url });
		for (let i = 0; i < 5; i++) await client.info(signal);
		fail = true;
		for (let i = 0; i < 5; i++) await client.info(signal).catch(() => {});

		expect(live.size).toBe(0);
	});
});
