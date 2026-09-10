import { describe, test, expect, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { samplersRoutes } from './samplers';
import { ProbeClient } from '../../poller/probe-client';

let server: ReturnType<typeof Bun.serve> | null = null;

afterEach(() => {
	server?.stop(true);
	server = null;
});

function probeServing(handler: (path: string, method: string) => Response) {
	const seen: string[] = [];
	server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			seen.push(`${req.method} ${url.pathname}`);
			return handler(url.pathname, req.method);
		},
	});
	return { probe: new ProbeClient({ tcpUrl: `http://localhost:${server.port}` }), seen };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const SAMPLER = {
	id: 'epc-timers',
	group: 'pending',
	title: 'openSeaChest EPC settings',
	issue: 270,
	wakes_drives: false,
	why: 'the parser has never seen real output',
};

function app(probe: ProbeClient | null) {
	return new Hono().route('/', samplersRoutes(probe));
}

describe('samplers proxy', () => {
	test('lists what the probe reports', async () => {
		const { probe } = probeServing(() => json([SAMPLER]));

		const resp = await app(probe).request('/samplers');

		expect(resp.status).toBe(200);
		expect(await resp.json()).toEqual([SAMPLER]);
	});

	// The probe does not register these routes without SPINWATCH_SAMPLERS=1, so
	// its 404 is the disabled state rather than a fault to surface as one.
	test('a probe 404 is reported as disabled, not as an error', async () => {
		const { probe } = probeServing(() => new Response('not found', { status: 404 }));

		for (const path of ['/samplers', '/samplers/epc-timers/run']) {
			const resp = await app(probe).request(path, { method: path.endsWith('/run') ? 'POST' : 'GET' });
			expect(resp.status).toBe(404);
		}
	});

	test('no probe configured reads as disabled too', async () => {
		const resp = await app(null).request('/samplers');

		expect(resp.status).toBe(404);
	});

	test('a run posts to the probe and returns its output', async () => {
		const { probe, seen } = probeServing(() => json({ ...SAMPLER, output: 'EPC Feature: Enabled\n', duration_ms: 12 }));

		const resp = await app(probe).request('/samplers/epc-timers/run', { method: 'POST' });

		expect(resp.status).toBe(200);
		expect(seen).toContain('POST /samplers/epc-timers/run');
		expect(((await resp.json()) as { output: string }).output).toBe('EPC Feature: Enabled\n');
	});

	// A GET must not run anything: the method is the difference between reading
	// the queue and executing a script as root on the host.
	test('the run route is POST-only', async () => {
		const { probe, seen } = probeServing(() => json([]));

		const resp = await app(probe).request('/samplers/epc-timers/run');

		expect(resp.status).toBe(404);
		expect(seen).toEqual([]);
	});

	test('an unreachable probe is a 502, distinct from disabled', async () => {
		const probe = new ProbeClient({ tcpUrl: 'http://localhost:1', timeoutMs: 50 });

		const resp = await app(probe).request('/samplers');

		expect(resp.status).toBe(502);
	});
});
