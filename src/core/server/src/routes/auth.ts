import { Hono, type Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import {
	type AuthConfig,
	verifyCredentials,
	signSession,
	setSessionCookie,
	clearSessionCookie,
	authenticate,
	createLoginRateLimiter,
	setupRequired,
} from '../auth';
import { log } from '../log';
import { MAX_PASSWORD_LENGTH } from '../db/queries/adminAccount';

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

	// What the frontend loads first: setup, login, or the app.
	app.get('/status', async c => {
		if (setupRequired(cfg)) return c.json({ setup_required: true, authenticated: false, user: null });
		const user = await authenticate(c, cfg);
		return c.json({ setup_required: false, authenticated: Boolean(user), user });
	});

	app.post('/login', async c => {
		if (setupRequired(cfg)) return c.json({ error: 'this instance has no admin account yet' }, 409);

		const key = clientKey(c);
		const gate = loginLimiter.reserve(key);
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many login attempts, try again later' }, 429);
		}

		let authenticated = false;
		try {
			let body: { username?: string; password?: string };
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: 'invalid request body' }, 400);
			}
			const username = (body.username ?? '').trim();
			const password = body.password ?? '';
			if (!username || !password) return c.json({ error: 'username and password required' }, 400);
			// Setup refuses longer, so it cannot match, and argon2 on it is wasted work.
			if (password.length > MAX_PASSWORD_LENGTH) return c.json({ error: 'invalid credentials' }, 401);
			authenticated = await verifyCredentials(cfg, username, password);
			if (!authenticated) {
				log.info('login failed', { client: key });
				return c.json({ error: 'invalid credentials' }, 401);
			}
			const token = await signSession(cfg, username);
			setSessionCookie(c, cfg, token);
			return c.json({ ok: true, user: username });
		} finally {
			// No username: a password pasted into that field must not reach the log.
			if (gate.finish(authenticated)) log.warn('login locked out after repeated failures', { client: key });
		}
	});

	app.post('/logout', c => {
		clearSessionCookie(c);
		return c.json({ ok: true });
	});

	return app;
}
