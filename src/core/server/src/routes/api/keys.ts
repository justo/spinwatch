import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listApiKeys, createApiKey, deleteApiKey } from '../../db/queries/apiKeys';

// Management endpoints for DB-backed API tokens. Session-only: the auth
// middleware refuses every token here (#496). The plaintext token is only ever
// returned from POST — the listing exposes just its display prefix. A key is
// read-only unless created with `access: "write"`.
export function keysRoutes(db: Database) {
	const app = new Hono();

	app.get('/keys', c => c.json(listApiKeys(db)));

	app.post('/keys', async c => {
		let body: { name?: string; access?: unknown };
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'invalid request body' }, 400);
		}
		const name = typeof body?.name === 'string' ? body.name.trim() : '';
		if (!name) return c.json({ error: 'name required' }, 400);
		if (name.length > 100) return c.json({ error: 'name too long' }, 400);
		if (body.access !== undefined && body.access !== 'read' && body.access !== 'write') {
			return c.json({ error: 'access must be "read" or "write"' }, 400);
		}
		const { key, token } = createApiKey(db, name, body.access === 'write' ? 'write' : 'read');
		return c.json({ ...key, token }, 201);
	});

	app.delete('/keys/:id', c => {
		const id = Number(c.req.param('id'));
		if (!Number.isInteger(id)) return c.json({ error: 'invalid id' }, 400);
		if (!deleteApiKey(db, id)) return c.json({ error: 'not found' }, 404);
		return c.json({ ok: true });
	});

	return app;
}
