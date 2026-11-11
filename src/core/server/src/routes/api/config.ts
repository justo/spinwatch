import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getConfig } from '../../db';
import { listDevices } from '../../db/queries/disks';
import { PROBE_OWNED_CONFIG_KEYS, servedConfig, upsertConfig, updateDeviceLabel } from '../../db/queries/config';

export function configRoutes(db: Database) {
	const app = new Hono();

	app.get('/config', c => c.json(servedConfig(getConfig(db))));

	app.patch('/config', async c => {
		const body = await c.req.json<Record<string, string>>();
		const owned = Object.keys(body).filter(k => PROBE_OWNED_CONFIG_KEYS.has(k));
		if (owned.length > 0) return c.json({ error: `read-only: ${owned.join(', ')}` }, 400);
		upsertConfig(db, body);
		return c.json({ ok: true });
	});

	// Lists all known disks with their current device path and pool.
	app.get('/config/devices', c => c.json(listDevices(db)));

	// Supports label updates. Pool/device changes require a new pool membership
	// (done server-side on the next poll-loop registerDisk call).
	app.patch('/config/devices/:id', async c => {
		const body = await c.req.json<{ label?: string }>();
		if (body.label !== undefined) updateDeviceLabel(db, c.req.param('id'), body.label);
		return c.json({ ok: true });
	});

	return app;
}
