import { Hono, type Context } from 'hono';
import { getConnInfo } from '@hono/bun';
import type { Database } from 'bun:sqlite';
import { type AuthConfig, setupRequired, signSession, setSessionCookie, createLoginRateLimiter } from '../auth';
import { AdminAccountError, createAdminAccount } from '../db/queries/adminAccount';

// First-run setup, step 1 (#243). See the `src/routes/setup.ts` row in
// src/core/server/AGENTS.md.
export function setupRoutes(db: Database, cfg: AuthConfig) {
	const app = new Hono();
	const limiter = createLoginRateLimiter();

	app.post('/account', async c => {
		if (!setupRequired(cfg)) {
			return c.json({ error: 'this instance already has an admin account' }, 409);
		}

		const key = clientKey(c);
		const gate = limiter.reserve(key);
		if (!gate.allowed) {
			c.header('Retry-After', String(gate.retryAfterSeconds));
			return c.json({ error: 'too many attempts, try again later' }, 429);
		}

		let created = false;
		try {
			let body: { username?: string; password?: string };
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: 'invalid request body' }, 400);
			}

			let account;
			try {
				account = await createAdminAccount(
					db,
					typeof body?.username === 'string' ? body.username : '',
					typeof body?.password === 'string' ? body.password : '',
				);
			} catch (e) {
				if (e instanceof AdminAccountError) return c.json({ error: e.message }, 400);
				throw e;
			}

			// Signed straight in: retyping what they just chose adds no security.
			created = true;
			setSessionCookie(c, cfg, await signSession(cfg, account.username));
			return c.json({ ok: true, user: account.username }, 201);
		} finally {
			gate.finish(created);
		}
	});

	return app;
}

// Keyed like the login limiter — see the note on its own clientKey.
function clientKey(c: Context): string {
	try {
		return getConnInfo(c).remote.address ?? 'unknown';
	} catch {
		return 'unknown';
	}
}
