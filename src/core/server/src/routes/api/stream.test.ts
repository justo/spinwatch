import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { openMemoryDb } from '../../db';
import { initAuth, authMiddleware } from '../../auth';
import { bootstrapAdminAccount } from '../../auth/bootstrap';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { sessionStore } from '../../db/queries/sessions';
import { createApiKey, deleteApiKey, verifyApiKey } from '../../db/queries/apiKeys';
import { authRoutes } from '../auth';
import { EventStream } from '../../stream';
import { streamRoutes } from './stream';

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter22', AUTH_SECRET: 'test-secret' };
const PING_MS = 15;

async function makeApp() {
	const db = openMemoryDb();
	await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, { log: () => {}, warn: () => {} });
	const cfg = await initAuth(CREDS as NodeJS.ProcessEnv, {
		loadAccount: () => getAdminAccount(db),
		sessions: sessionStore(db),
	});
	cfg.verifyApiKey = token => verifyApiKey(db, token);
	const events = new EventStream();
	const app = new Hono();
	app.route('/api/auth', authRoutes(cfg));
	app.use('/api/*', authMiddleware(cfg));
	app.route('/api', streamRoutes(events, cfg, PING_MS));
	return { app, db, events };
}

const req = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

async function login(app: Hono): Promise<string> {
	const res = await app.fetch(
		req('/api/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'admin', password: 'hunter22' }),
		}),
	);
	return res.headers.get('set-cookie')!.split(';')[0]!;
}

// True once the body ends or errors (an abort), false if it is still open after `ms`.
async function endsWithin(res: Response, ms: number): Promise<boolean> {
	const reader = res.body!.getReader();
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const read = reader.read().catch(() => ({ done: true, value: undefined }));
		const next = await Promise.race([read, Bun.sleep(deadline - Date.now()).then(() => null)]);
		if (next === null) break;
		if (next.done) return true;
	}
	await reader.cancel().catch(() => {});
	return false;
}

test('a quiet stream sends its headers and a ping at once', async () => {
	const app = new Hono();
	app.route('/api', streamRoutes(new EventStream()));
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
	try {
		// The periodic ping is 30 s away, so only the opening one can answer within this.
		const res = await fetch(`http://127.0.0.1:${server.port}/api/stream`, { signal: AbortSignal.timeout(2_000) });
		expect(res.headers.get('content-type')).toContain('text/event-stream');
		const reader = res.body!.getReader();
		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toMatch(/^event: ping\ndata: \{"ts":\d+\}\n\n$/);
		await reader.cancel();
	} finally {
		await server.stop(true);
	}
});

describe('GET /api/stream re-checks auth on each ping (#528)', () => {
	test('stays open while the session lives', async () => {
		const { app } = await makeApp();
		const cookie = await login(app);
		const res = await app.fetch(req('/api/stream', { headers: { Cookie: cookie } }));
		expect(res.status).toBe(200);
		expect(await endsWithin(res, PING_MS * 5)).toBe(false);
	});

	test('a disconnected request closes its body and unsubscribes', async () => {
		const { app, events } = await makeApp();
		const cookie = await login(app);
		const request = new AbortController();
		const res = await app.fetch(req('/api/stream', { headers: { Cookie: cookie }, signal: request.signal }));
		const reader = res.body!.getReader();
		await reader.read(); // the opening ping
		const read = reader.read();
		request.abort();
		expect(await read).toMatchObject({ done: true });
		events.emit('wake', { i: 0 });
		expect(await reader.read()).toMatchObject({ done: true });
	});

	test('ends after logout', async () => {
		const { app } = await makeApp();
		const cookie = await login(app);
		const res = await app.fetch(req('/api/stream', { headers: { Cookie: cookie } }));
		await app.fetch(req('/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } }));
		expect(await endsWithin(res, PING_MS * 10)).toBe(true);
	});

	test('ends when its API key is revoked', async () => {
		const { app, db } = await makeApp();
		const { key, token } = createApiKey(db, 'dash');
		const res = await app.fetch(req('/api/stream', { headers: { 'X-API-Key': token } }));
		expect(res.status).toBe(200);
		deleteApiKey(db, key.id);
		expect(await endsWithin(res, PING_MS * 10)).toBe(true);
	});

	test('aborts, not closes, a client that stops reading', async () => {
		const { app, events } = await makeApp();
		const cookie = await login(app);
		const res = await app.fetch(req('/api/stream', { headers: { Cookie: cookie } }));
		events.emit('wake', { i: 0 });
		await Bun.sleep(PING_MS * 5);
		const reader = res.body!.getReader();
		const ended = await Promise.race([
			(async () => {
				try {
					while (!(await reader.read()).done);
					return 'closed';
				} catch {
					return 'aborted';
				}
			})(),
			Bun.sleep(PING_MS * 10).then(() => 'open'),
		]);
		expect(ended).toBe('aborted');
	});

	test('keeps a reading client through a burst', async () => {
		const { app, events } = await makeApp();
		const cookie = await login(app);
		const res = await app.fetch(req('/api/stream', { headers: { Cookie: cookie } }));
		for (let i = 0; i < 2_000; i++) events.emit('wake', { i });
		const reader = res.body!.getReader();
		const dec = new TextDecoder();
		let text = '';
		while (!text.includes('"i":1999')) {
			const next = await reader.read();
			if (next.done) break;
			text += dec.decode(next.value);
		}
		expect(text).toContain('"i":1999');
		await reader.cancel();
	});
});
