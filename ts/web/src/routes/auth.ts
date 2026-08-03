import { Hono, type Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import {
	type AuthConfig,
	verifyCredentials,
	signSession,
	setSessionCookie,
	clearSessionCookie,
	authenticateRequest,
	renewSessionCookie,
	createLoginRateLimiter,
} from '../auth';

// Rate-limit key: the client's socket address. The web port is exposed
// directly (no trusted reverse proxy), so we don't honour spoofable
// X-Forwarded-For headers. When the address is unavailable (e.g. unit tests),
// everything shares one bucket — still a valid brute-force ceiling.
function clientKey(c: Context): string {
	try {
		return getConnInfo(c).remote.address ?? 'unknown';
	} catch {
		return 'unknown';
	}
}

// Unprotected auth endpoints. Mounted at /api/auth, BEFORE the auth middleware.
export function authRoutes(cfg: AuthConfig) {
	const app = new Hono();
	const loginLimiter = createLoginRateLimiter();

	// Whether auth is on and whether this request is already authenticated.
	// The frontend calls this on load to decide between the login page and app.
	app.get('/status', async c => {
		if (!cfg.enabled) return c.json({ enabled: false, authenticated: true, user: null });
		const auth = await authenticateRequest(c, cfg);
		// The SPA calls this on every load, so it's the most reliable place to
		// slide a long-lived session forward before it lapses.
		await renewSessionCookie(c, cfg, auth);
		return c.json({ enabled: true, authenticated: Boolean(auth), user: auth?.principal ?? null });
	});

	app.post('/login', async c => {
		if (!cfg.enabled) return c.json({ ok: true, user: null });

		const key = clientKey(c);
		const gate = loginLimiter.check(key);
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many login attempts, try again later' }, 429);
		}

		let body: { username?: string; password?: string };
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'invalid request body' }, 400);
		}
		const username = (body.username ?? '').trim();
		const password = body.password ?? '';
		if (!username || !password) return c.json({ error: 'username and password required' }, 400);
		const ok = await verifyCredentials(cfg, username, password);
		if (!ok) {
			loginLimiter.recordFailure(key);
			return c.json({ error: 'invalid credentials' }, 401);
		}
		loginLimiter.reset(key);
		const token = await signSession(cfg, username);
		setSessionCookie(c, cfg, token);
		return c.json({ ok: true, user: username });
	});

	app.post('/logout', c => {
		clearSessionCookie(c);
		return c.json({ ok: true });
	});

	return app;
}
