import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getPreference, isPreferenceKey, MAX_PREFERENCE_BYTES, setPreference } from '../../db/queries/preferences';

export function preferencesRoutes(db: Database) {
	const app = new Hono();

	app.get('/preferences/:key', c => {
		const key = c.req.param('key');
		if (!isPreferenceKey(key)) return c.json({ error: 'unknown preference' }, 404);
		return c.json({ value: getPreference(db, key) });
	});

	app.put('/preferences/:key', async c => {
		const key = c.req.param('key');
		if (!isPreferenceKey(key)) return c.json({ error: 'unknown preference' }, 404);
		const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
		const value = body?.value;
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			return c.json({ error: 'value must be an object' }, 400);
		}
		const json = JSON.stringify(value);
		if (Buffer.byteLength(json) > MAX_PREFERENCE_BYTES) return c.json({ error: 'value too large' }, 413);
		setPreference(db, key, json);
		return c.json({ ok: true });
	});

	return app;
}
