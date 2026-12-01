import { describe, test, expect } from 'bun:test';
import { Hono } from 'hono';
import { openMemoryDb } from '../../db';
import { preferencesRoutes } from './preferences';

function makeApp() {
	const app = new Hono();
	app.route('/api', preferencesRoutes(openMemoryDb()));
	return app;
}

const put = (app: Hono, key: string, body: unknown) =>
	app.request(`/api/preferences/${key}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

describe('preferences routes', () => {
	test('an unset preference reads as null, and a saved one reads back', async () => {
		const app = makeApp();
		expect(await (await app.request('/api/preferences/dashboard')).json()).toEqual({ value: null });
		const value = { cards: [{ id: 'live-power', on: true }], window: '7d' };
		expect((await put(app, 'dashboard', { value })).status).toBe(200);
		expect((await put(app, 'dashboard', { value: { ...value, window: '1h' } })).status).toBe(200);
		expect(await (await app.request('/api/preferences/dashboard')).json()).toEqual({
			value: { ...value, window: '1h' },
		});
	});

	test('unknown keys, non-objects and oversized values are refused', async () => {
		const app = makeApp();
		expect((await app.request('/api/preferences/other')).status).toBe(404);
		expect((await put(app, 'other', { value: {} })).status).toBe(404);
		expect((await put(app, 'dashboard', { value: [1] })).status).toBe(400);
		expect((await put(app, 'dashboard', { value: 'x' })).status).toBe(400);
		expect((await put(app, 'dashboard', {})).status).toBe(400);
		expect((await put(app, 'dashboard', { value: { blob: 'x'.repeat(20_000) } })).status).toBe(413);
		// Under the cap in characters, over it in bytes.
		expect((await put(app, 'dashboard', { value: { blob: '池'.repeat(6_000) } })).status).toBe(413);
	});
});
