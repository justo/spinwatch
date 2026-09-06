import { Hono, type Context } from 'hono';
import { getConnInfo } from 'hono/bun';
import type { Database } from 'bun:sqlite';
import { type AuthConfig, setupRequired, signSession, setSessionCookie, createLoginRateLimiter } from '../auth';
import { AdminAccountError, createAdminAccount } from '../db/queries/adminAccount';

// First-run setup, step 1: claiming the instance (#243). Public by necessity,
// and closed the moment an account exists — see the `src/routes/setup.ts` row
// in src/core/server/CLAUDE.md.
export function setupRoutes(db: Database, cfg: AuthConfig) {
	const app = new Hono();
	const limiter = createLoginRateLimiter();

	app.post('/account', async c => {
		if (!setupRequired(cfg)) {
			return c.json({ error: 'this instance already has an admin account' }, 409);
		}

		const key = clientKey(c);
		const gate = limiter.check(key);
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many attempts, try again later' }, 429);
		}

		let body: { username?: string; password?: string };
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'invalid request body' }, 400);
		}

		let account;
		try {
			account = await createAdminAccount(db, body.username ?? '', body.password ?? '');
		} catch (e) {
			if (e instanceof AdminAccountError) {
				limiter.recordFailure(key);
				return c.json({ error: e.message }, 400);
			}
			throw e;
		}

		// Signed straight in: making the operator retype what they just chose adds
		// no security, and the next step asks for a real credential.
		limiter.reset(key);
		setSessionCookie(c, cfg, await signSession(cfg, account.username));
		return c.json({ ok: true, user: account.username }, 201);
	});

	return app;
}

// Same reasoning as the login limiter's key: the web port is exposed directly,
// so a spoofable X-Forwarded-For is not honoured.
function clientKey(c: Context): string {
	try {
		return getConnInfo(c).remote.address ?? 'unknown';
	} catch {
		return 'unknown';
	}
}
