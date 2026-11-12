import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { initAuth, authMiddleware } from '../auth';
import { bootstrapAdminAccount } from '../auth/bootstrap';
import { openMemoryDb } from '../db';
import { getAdminAccount } from '../db/queries/adminAccount';
import { authRoutes } from './auth';
import { setupRoutes } from './setup';
import { log } from '../log';

const quiet = { log: () => {}, warn: () => {} };

// Builds a web app wired exactly like index.ts: the boot-time seed, public auth
// and setup routes, then the guard, then a protected sample route.
async function makeApp(env: Record<string, string | undefined>) {
	const db = openMemoryDb();
	await bootstrapAdminAccount(db, env as NodeJS.ProcessEnv, quiet);
	const cfg = await initAuth(env as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
	const app = new Hono();
	app.route('/api/auth', authRoutes(cfg));
	app.route('/api/setup', setupRoutes(db, cfg));
	app.use('/api/*', authMiddleware(cfg));
	app.get('/api/secret', c => c.json({ ok: true }));
	app.post('/api/secret', c => c.json({ ok: true }));
	app.put('/api/platform/credential', c => c.json({ ok: true }));
	return app;
}

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter22', AUTH_SECRET: 'test-secret' };

function req(path: string, init?: RequestInit) {
	return new Request(`http://localhost${path}`, init);
}
// Response.json() is `unknown`, and `task server:build` typechecks this file —
// so every body read goes through one of these rather than a cast per call site.
type StatusBody = { setup_required: boolean; authenticated: boolean; user: string | null };

async function statusOf(app: Hono, cookie?: string): Promise<StatusBody> {
	const res = await app.fetch(req('/api/auth/status', cookie ? { headers: { cookie } } : undefined));
	return (await res.json()) as StatusBody;
}

async function errorOf(res: Response): Promise<string> {
	return ((await res.json()) as { error?: string }).error ?? '';
}

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}) {
	return req(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
}

describe('before the instance is claimed (#243)', () => {
	test('every protected route is closed and status says setup is required', async () => {
		const app = await makeApp({});
		expect((await app.fetch(req('/api/secret'))).status).toBe(401);
		expect(await statusOf(app)).toEqual({ setup_required: true, authenticated: false, user: null });
	});

	test('an API token does not get in ahead of the operator', async () => {
		const app = await makeApp({ API_TOKEN: 'dev-token-xyz', AUTH_SECRET: 'test-secret' });
		const res = await app.fetch(req('/api/secret', { headers: { authorization: 'Bearer dev-token-xyz' } }));
		expect(res.status).toBe(401);
	});

	test('login has nothing to check against', async () => {
		const app = await makeApp({});
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }));
		expect(res.status).toBe(409);
	});

	test('setup creates the account and signs the operator straight in', async () => {
		const app = await makeApp({});
		const res = await app.fetch(jsonPost('/api/setup/account', { username: 'admin', password: 'hunter22' }));
		expect(res.status).toBe(201);
		const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
		expect((await app.fetch(req('/api/secret', { headers: { cookie } }))).status).toBe(200);
	});

	test('setup closes once an account exists, so it is not an account-reset endpoint', async () => {
		const app = await makeApp({});
		expect((await app.fetch(jsonPost('/api/setup/account', { username: 'admin', password: 'hunter22' }))).status).toBe(
			201,
		);
		const second = await app.fetch(jsonPost('/api/setup/account', { username: 'mallory', password: 'hunter22' }));
		expect(second.status).toBe(409);
		const login = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }));
		expect(login.status).toBe(200);
	});

	test('a short password is refused with the reason', async () => {
		const app = await makeApp({});
		const res = await app.fetch(jsonPost('/api/setup/account', { username: 'admin', password: 'short' }));
		expect(res.status).toBe(400);
		expect(await errorOf(res)).toContain('8 characters');
	});

	test('repeated bad setup attempts are rate limited', async () => {
		const app = await makeApp({});
		const bad = () => app.fetch(jsonPost('/api/setup/account', { username: '', password: 'hunter22' }));
		for (let i = 0; i < 5; i++) expect((await bad()).status).toBe(400);
		expect((await bad()).status).toBe(429);
	});
});

describe('the environment seeds the account, it does not configure it', () => {
	test('AUTH_USERNAME + AUTH_PASSWORD create the account on first boot', async () => {
		const app = await makeApp(CREDS);
		expect((await statusOf(app)).setup_required).toBe(false);
		expect((await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }))).status).toBe(
			200,
		);
	});

	test('a later change to the seed does nothing — the database is the source of truth', async () => {
		const db = openMemoryDb();
		await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, quiet);
		await bootstrapAdminAccount(db, { ...CREDS, AUTH_USERNAME: 'someone-else' } as NodeJS.ProcessEnv, quiet);
		expect(getAdminAccount(db)?.username).toBe('admin');
	});

	test('AUTH_RESET clears the account and returns the instance to setup', async () => {
		const db = openMemoryDb();
		await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, quiet);
		// The seed is still set, so a reset that only deleted would be undone by it.
		await bootstrapAdminAccount(db, { ...CREDS, AUTH_RESET: '1', AUTH_USERNAME: '' } as NodeJS.ProcessEnv, quiet);
		expect(getAdminAccount(db)).toBeNull();
	});

	test('a seed too short to be a password leaves setup reachable rather than crashing the boot', async () => {
		const app = await makeApp({ AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'no' });
		expect((await statusOf(app)).setup_required).toBe(true);
	});
});

describe('auth enabled', () => {
	test('protected route is 401 without a session', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(req('/api/secret'));
		expect(res.status).toBe(401);
	});

	test('status endpoint stays public', async () => {
		const app = await makeApp(CREDS);
		expect((await app.fetch(req('/api/auth/status'))).status).toBe(200);
		expect(await statusOf(app)).toEqual({ setup_required: false, authenticated: false, user: null });
	});

	test('bad credentials are rejected', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'nope' }));
		expect(res.status).toBe(401);
	});

	test('a password longer than setup allows is refused without hashing it (#491)', async () => {
		const app = await makeApp(CREDS);
		const started = performance.now();
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'x'.repeat(5000) }));
		expect(res.status).toBe(401);
		expect(performance.now() - started).toBeLessThan(50);
	});

	test('login sets a cookie that unlocks protected routes', async () => {
		const app = await makeApp(CREDS);
		const login = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }));
		expect(login.status).toBe(200);
		const cookie = login.headers.get('set-cookie');
		expect(cookie).toContain('sw_session=');
		expect(cookie?.toLowerCase()).toContain('httponly');

		const sessionCookie = cookie!.split(';')[0]!;
		const res = await app.fetch(req('/api/secret', { headers: { cookie: sessionCookie } }));
		expect(res.status).toBe(200);

		expect(await statusOf(app, sessionCookie)).toEqual({ setup_required: false, authenticated: true, user: 'admin' });
	});

	test('a tampered cookie is rejected', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(req('/api/secret', { headers: { cookie: 'sw_session=forged.signature' } }));
		expect(res.status).toBe(401);
	});

	test('repeated bad logins are rate limited', async () => {
		const app = await makeApp(CREDS);
		const bad = () => app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'nope' }));
		// Default ceiling is 5 attempts per window; the 6th is throttled.
		for (let i = 0; i < 5; i++) expect((await bad()).status).toBe(401);
		const limited = await bad();
		expect(limited.status).toBe(429);
		expect(limited.headers.get('retry-after')).toBeTruthy();
	});

	test('parallel bad logins cannot exceed the five-attempt budget', async () => {
		const app = await makeApp(CREDS);
		const responses = await Promise.all(
			Array.from({ length: 10 }, () => app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'nope' }))),
		);
		expect(responses.filter(r => r.status === 401)).toHaveLength(5);
		expect(responses.filter(r => r.status === 429)).toHaveLength(5);
		for (const res of responses.filter(r => r.status === 429)) expect(res.headers.get('Retry-After')).toBeTruthy();
		expect((await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }))).status).toBe(
			429,
		);
	});

	test('a locked-out client cannot spoof its address or lock out another client', async () => {
		const app = await makeApp(CREDS);
		const client = (address: string) => ({ server: { requestIP: () => ({ address, family: 'IPv4', port: 12345 }) } });
		for (let i = 0; i < 5; i++) {
			await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'nope' }), client('192.0.2.1'));
		}
		const spoofed = await app.fetch(
			jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }, { 'X-Forwarded-For': '192.0.2.2' }),
			client('192.0.2.1'),
		);
		expect(spoofed.status).toBe(429);
		const other = await app.fetch(
			jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }),
			client('192.0.2.2'),
		);
		expect(other.status).toBe(200);
	});

	test('a lockout warns once per window and never logs the username field', async () => {
		const app = await makeApp(CREDS);
		const lines: Array<Record<string, unknown>> = [];
		log.setSinks([{ write: line => void lines.push(JSON.parse(line) as Record<string, unknown>) }]);
		try {
			const pasted = 'my-password-pasted-here';
			for (let i = 0; i < 20; i++) await app.fetch(jsonPost('/api/auth/login', { username: pasted, password: 'nope' }));
			expect(lines.filter(l => l.level === 'WARN').map(l => l.msg)).toEqual([
				'login locked out after repeated failures',
			]);
			expect(JSON.stringify(lines)).not.toContain(pasted);
		} finally {
			log.setSinks([]);
		}
	});

	test('logout clears the cookie', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(req('/api/auth/logout', { method: 'POST' }));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie') ?? '').toContain('sw_session=');
	});

	test('a session naming an account that no longer exists is dead', async () => {
		const db = openMemoryDb();
		await bootstrapAdminAccount(db, CREDS as NodeJS.ProcessEnv, quiet);
		const cfg = await initAuth(CREDS as NodeJS.ProcessEnv, { loadAccount: () => getAdminAccount(db) });
		const app = new Hono();
		app.route('/api/auth', authRoutes(cfg));
		app.use('/api/*', authMiddleware(cfg));
		app.get('/api/secret', c => c.json({ ok: true }));

		const login = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }));
		const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
		expect((await app.fetch(req('/api/secret', { headers: { cookie } }))).status).toBe(200);

		await bootstrapAdminAccount(db, { AUTH_RESET: '1' } as NodeJS.ProcessEnv, quiet);
		expect((await app.fetch(req('/api/secret', { headers: { cookie } }))).status).toBe(401);
	});
});

describe('session lifetime', () => {
	async function loginCookie(env: Record<string, string | undefined>) {
		const app = await makeApp(env);
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter22' }));
		return res.headers.get('set-cookie')!;
	}

	test('defaults to a 30-day cookie', async () => {
		expect(await loginCookie(CREDS)).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
	});

	test('AUTH_SESSION_TTL_DAYS overrides the default', async () => {
		expect(await loginCookie({ ...CREDS, AUTH_SESSION_TTL_DAYS: '90' })).toContain(`Max-Age=${90 * 24 * 60 * 60}`);
	});

	test('an unusable AUTH_SESSION_TTL_DAYS falls back to the default', async () => {
		expect(await loginCookie({ ...CREDS, AUTH_SESSION_TTL_DAYS: 'banana' })).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
	});
});

describe('API token', () => {
	const env = { ...CREDS, API_TOKEN: 'dev-token-xyz' };

	test('valid bearer token unlocks protected routes', async () => {
		const app = await makeApp(env);
		const res = await app.fetch(req('/api/secret', { headers: { authorization: 'Bearer dev-token-xyz' } }));
		expect(res.status).toBe(200);
	});

	test('X-API-Key header also works', async () => {
		const app = await makeApp(env);
		const res = await app.fetch(req('/api/secret', { headers: { 'x-api-key': 'dev-token-xyz' } }));
		expect(res.status).toBe(200);
	});

	test('wrong token is rejected', async () => {
		const app = await makeApp(env);
		const res = await app.fetch(req('/api/secret', { headers: { authorization: 'Bearer wrong' } }));
		expect(res.status).toBe(401);
	});
});

describe('API token access (#496)', () => {
	const bearer = (method: string, path: string, token: string) =>
		req(path, { method, headers: { Authorization: `Bearer ${token}` } });

	test('API_TOKEN is read-only unless API_TOKEN_ACCESS=write', async () => {
		const reader = await makeApp({ ...CREDS, API_TOKEN: 'tok' });
		expect((await reader.fetch(bearer('GET', '/api/secret', 'tok'))).status).toBe(200);
		expect((await reader.fetch(bearer('POST', '/api/secret', 'tok'))).status).toBe(403);

		const writer = await makeApp({ ...CREDS, API_TOKEN: 'tok', API_TOKEN_ACCESS: 'write' });
		expect((await writer.fetch(bearer('POST', '/api/secret', 'tok'))).status).toBe(200);
		expect((await writer.fetch(bearer('PUT', '/api/platform/credential', 'tok'))).status).toBe(403);
	});
});
