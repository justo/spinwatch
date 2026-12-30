import { Hono, type Context } from 'hono';
import type { Database } from 'bun:sqlite';
import {
	AdminAccountError,
	MAX_PASSWORD_LENGTH,
	changeAdminPassword,
	validatePassword,
} from '../db/queries/adminAccount';
import { hashToken } from '../db/queries/apiKeys';
import { getConnInfo } from '@hono/bun';
import { getCookie } from 'hono/cookie';
import {
	type AuthConfig,
	verifyCredentials,
	signSession,
	setSessionCookie,
	clearSessionCookie,
	authenticate,
	authenticateSession,
	endSession,
	SESSION_COOKIE,
	createLoginRateLimiter,
	setupRequired,
} from '../auth';
import { log } from '../log';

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
// `db` is absent only in tests that never sign out or change the password.
export function authRoutes(cfg: AuthConfig, db?: Database) {
	const app = new Hono();
	const loginLimiter = createLoginRateLimiter();
	const passwordLimiter = createLoginRateLimiter();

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
			const username = typeof body?.username === 'string' ? body.username.trim() : '';
			const password = typeof body?.password === 'string' ? body.password : '';
			if (!username || !password) return c.json({ error: 'username and password required' }, 400);
			// Setup refuses longer, so it cannot match, and argon2 on it is wasted work.
			if (password.length > MAX_PASSWORD_LENGTH) return c.json({ error: 'invalid credentials' }, 401);
			const hashBefore = cfg.account()?.passwordHash;
			authenticated = await verifyCredentials(cfg, username, password);
			// A password change during the verify must not leave this login a session.
			if (authenticated && cfg.account()?.passwordHash !== hashBefore) authenticated = false;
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

	app.post('/logout', async c => {
		const cookie = getCookie(c, SESSION_COOKIE);
		if (cookie) await endSession(cfg, cookie);
		clearSessionCookie(c);
		return c.json({ ok: true });
	});

	// Session-only: a token must not be able to take the account over.
	app.post('/password', async c => {
		const session = await authenticateSession(c, cfg);
		if (!db || !session) return c.json({ error: 'unauthorized' }, 401);
		// Per session, so a stolen cookie cannot lock the owner out of the one change that evicts it.
		const gate = passwordLimiter.reserve(`session:${hashToken(session.id)}`);
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many wrong passwords; try again later' }, 429);
		}
		let authenticated = false;
		try {
			const body = (await c.req.json().catch(() => null)) as { current?: unknown; next?: unknown } | null;
			const current = typeof body?.current === 'string' ? body.current : '';
			const next = typeof body?.next === 'string' ? body.next : '';
			const account = cfg.account();
			if (!account || !current || current.length > MAX_PASSWORD_LENGTH) {
				return c.json({ error: 'wrong password' }, 403);
			}
			authenticated = await Bun.password.verify(current, account.passwordHash);
			if (!authenticated) return c.json({ error: 'wrong password' }, 403);
			try {
				const hash = await Bun.password.hash(validatePassword(next));
				// Recheck after hashing, then create the replacement session row before yielding again.
				if (!changeAdminPassword(db, hash, { passwordHash: account.passwordHash, sessionId: session.id })) {
					return c.json({ error: 'account or session changed; sign in again' }, 401);
				}
			} catch (err) {
				if (err instanceof AdminAccountError) return c.json({ error: err.message }, 400);
				throw err;
			}
			log.info('admin password changed; every other session ended');
			setSessionCookie(c, cfg, await signSession(cfg, account.username));
			return c.json({ ok: true });
		} finally {
			if (gate.finish(authenticated)) log.warn('password change locked out after wrong passwords');
		}
	});

	return app;
}
