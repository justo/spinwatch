import { describe, test, expect, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { samplersRoutes } from './samplers';

// Against a real Unix socket rather than a mocked fetch: the whole point of the
// design is that the gate is a socket that does or does not exist (#271), and a
// mock cannot express that.

let server: ReturnType<typeof Bun.serve> | null = null;
let dir: string | null = null;
const saved = process.env.SAMPLER_SOCKET;

afterEach(() => {
	server?.stop(true);
	server = null;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = null;
	if (saved === undefined) delete process.env.SAMPLER_SOCKET;
	else process.env.SAMPLER_SOCKET = saved;
});

const SAMPLER = {
	id: 'epc-timers',
	group: 'pending',
	title: 'openSeaChest EPC settings',
	issue: 270,
	wakes_drives: false,
	why: 'the parser has never seen real output',
};

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Stands in for the devtools container listening on the shared volume.
function devtoolsServing(handler: (path: string, method: string) => Response) {
	dir = mkdtempSync(join(tmpdir(), 'sw-devtools-'));
	const socket = join(dir, 'devtools.sock');
	const seen: string[] = [];
	server = Bun.serve({
		unix: socket,
		fetch(req) {
			const url = new URL(req.url);
			seen.push(`${req.method} ${url.pathname}`);
			return handler(url.pathname, req.method);
		},
	});
	process.env.SAMPLER_SOCKET = socket;
	return seen;
}

const app = () => new Hono().route('/', samplersRoutes());

describe('samplers proxy', () => {
	test('lists what devtools reports', async () => {
		devtoolsServing(() => json([SAMPLER]));

		const resp = await app().request('/samplers');

		expect(resp.status).toBe(200);
		expect(await resp.json()).toEqual([SAMPLER]);
	});

	// The gate. No devtools service deployed means no socket configured, and
	// both routes must read as "no such page" rather than as a broken feature.
	test('no SAMPLER_SOCKET reads as disabled on both routes', async () => {
		delete process.env.SAMPLER_SOCKET;

		for (const [path, method] of [
			['/samplers', 'GET'],
			['/samplers/epc-timers/run', 'POST'],
		] as const) {
			expect((await app().request(path, { method })).status).toBe(404);
		}
	});

	test('a configured socket with nothing listening is a 502, distinct from disabled', async () => {
		process.env.SAMPLER_SOCKET = join(tmpdir(), 'sw-devtools-absent.sock');

		expect((await app().request('/samplers')).status).toBe(502);
	});

	test('a run posts to devtools and returns its output', async () => {
		const seen = devtoolsServing(() => json({ ...SAMPLER, output: 'EPC Feature: Enabled\n', duration_ms: 12 }));

		const resp = await app().request('/samplers/epc-timers/run', { method: 'POST' });

		expect(resp.status).toBe(200);
		expect(seen).toContain('POST /samplers/epc-timers/run');
		expect(((await resp.json()) as { output: string }).output).toBe('EPC Feature: Enabled\n');
	});

	// A GET must not run anything: the method is the difference between reading
	// the queue and executing a script as root on the host.
	test('the run route is POST-only', async () => {
		const seen = devtoolsServing(() => json([]));

		expect((await app().request('/samplers/epc-timers/run')).status).toBe(404);
		expect(seen).toEqual([]);
	});

	test('an unknown sampler is relayed as 404, not as a fault', async () => {
		devtoolsServing(() => new Response('no such sampler', { status: 404 }));

		const resp = await app().request('/samplers/nope/run', { method: 'POST' });

		expect(resp.status).toBe(404);
		expect(await resp.json()).toEqual({ error: 'no such sampler' });
	});
});
