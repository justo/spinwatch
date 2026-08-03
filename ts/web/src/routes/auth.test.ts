import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { initAuth, authMiddleware } from '../auth';
import { authRoutes } from './auth';

// Builds a web app wired exactly like index.ts: public auth routes, then the
// guard, then a protected sample route.
async function makeApp(env: Record<string, string | undefined>) {
	const cfg = await initAuth(env as NodeJS.ProcessEnv);
	const app = new Hono();
	app.route('/api/auth', authRoutes(cfg));
	app.use('/api/*', authMiddleware(cfg));
	app.get('/api/secret', c => c.json({ ok: true }));
	return app;
}

const CREDS = { AUTH_USERNAME: 'admin', AUTH_PASSWORD: 'hunter2', AUTH_SECRET: 'test-secret' };

function req(path: string, init?: RequestInit) {
	return new Request(`http://localhost${path}`, init);
}
function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}) {
	return req(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
}

describe('auth disabled (no credentials)', () => {
	test('protected routes are open and status reports authenticated', async () => {
		const app = await makeApp({});
		expect((await app.fetch(req('/api/secret'))).status).toBe(200);
		const status = await (await app.fetch(req('/api/auth/status'))).json();
		expect(status).toEqual({ enabled: false, authenticated: true, user: null });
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
		const res = await app.fetch(req('/api/auth/status'));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ enabled: true, authenticated: false, user: null });
	});

	test('bad credentials are rejected', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'nope' }));
		expect(res.status).toBe(401);
	});

	test('login sets a cookie that unlocks protected routes', async () => {
		const app = await makeApp(CREDS);
		const login = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter2' }));
		expect(login.status).toBe(200);
		const cookie = login.headers.get('set-cookie');
		expect(cookie).toContain('sw_session=');
		expect(cookie?.toLowerCase()).toContain('httponly');

		const sessionCookie = cookie!.split(';')[0]!;
		const res = await app.fetch(req('/api/secret', { headers: { cookie: sessionCookie } }));
		expect(res.status).toBe(200);

		const status = await (await app.fetch(req('/api/auth/status', { headers: { cookie: sessionCookie } }))).json();
		expect(status).toEqual({ enabled: true, authenticated: true, user: 'admin' });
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

	test('logout clears the cookie', async () => {
		const app = await makeApp(CREDS);
		const res = await app.fetch(req('/api/auth/logout', { method: 'POST' }));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie') ?? '').toContain('sw_session=');
	});
});

describe('session lifetime', () => {
	async function loginCookie(env: Record<string, string | undefined>) {
		const app = await makeApp(env);
		const res = await app.fetch(jsonPost('/api/auth/login', { username: 'admin', password: 'hunter2' }));
		const setCookie = res.headers.get('set-cookie')!;
		return { app, setCookie, cookie: setCookie.split(';')[0]! };
	}

	test('defaults to a 30-day cookie', async () => {
		const { setCookie } = await loginCookie(CREDS);
		expect(setCookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
	});

	test('AUTH_SESSION_TTL_DAYS overrides the default', async () => {
		const { setCookie } = await loginCookie({ ...CREDS, AUTH_SESSION_TTL_DAYS: '90' });
		expect(setCookie).toContain(`Max-Age=${90 * 24 * 60 * 60}`);
	});

	test('an unusable AUTH_SESSION_TTL_DAYS falls back to the default', async () => {
		const { setCookie } = await loginCookie({ ...CREDS, AUTH_SESSION_TTL_DAYS: 'banana' });
		expect(setCookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
	});

	test('a session past its halfway mark is slid forward on any authenticated request', async () => {
		// A cookie minted under a 1-day TTL has well under half of a 30-day life
		// left — the same shape as an old cookie meeting the longer default.
		const { cookie } = await loginCookie({ ...CREDS, AUTH_SESSION_TTL_DAYS: '1' });
		const app = await makeApp({ ...CREDS, AUTH_SESSION_TTL_DAYS: '30' });

		const res = await app.fetch(req('/api/secret', { headers: { cookie } }));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toContain(`Max-Age=${30 * 24 * 60 * 60}`);

		const status = await app.fetch(req('/api/auth/status', { headers: { cookie } }));
		expect(status.headers.get('set-cookie')).toContain('sw_session=');
		expect(await status.json()).toEqual({ enabled: true, authenticated: true, user: 'admin' });
	});

	test('a fresh session is not re-issued on every request', async () => {
		const { app, cookie } = await loginCookie(CREDS);
		const res = await app.fetch(req('/api/secret', { headers: { cookie } }));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toBeNull();
	});

	test('token auth never sets a session cookie', async () => {
		const app = await makeApp({ ...CREDS, API_TOKEN: 'dev-token-xyz' });
		const res = await app.fetch(req('/api/secret', { headers: { authorization: 'Bearer dev-token-xyz' } }));
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toBeNull();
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

	test('an API token alone (no username/password) enables auth', async () => {
		const app = await makeApp({ API_TOKEN: 'dev-token-xyz', AUTH_SECRET: 'test-secret' });
		expect((await app.fetch(req('/api/secret'))).status).toBe(401);
		const ok = await app.fetch(req('/api/secret', { headers: { authorization: 'Bearer dev-token-xyz' } }));
		expect(ok.status).toBe(200);
		const status = await (await app.fetch(req('/api/auth/status'))).json();
		expect(status).toEqual({ enabled: true, authenticated: false, user: null });
	});
});
