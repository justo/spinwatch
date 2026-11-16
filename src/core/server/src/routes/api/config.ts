import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getConfig } from '../../db';
import { listDevices } from '../../db/queries/disks';
import {
	MAX_DEVICE_LABEL_LENGTH,
	PROBE_OWNED_CONFIG_KEYS,
	servedConfig,
	upsertConfig,
	updateDeviceLabel,
	validateConfigPatch,
} from '../../db/queries/config';

export function configRoutes(db: Database) {
	const app = new Hono();

	app.get('/config', c => c.json(servedConfig(getConfig(db))));

	app.patch('/config', async c => {
		const body = await c.req.json().catch(() => null);
		if (body === null) return c.json({ error: 'invalid JSON body' }, 400);
		const owned = Object.keys(body).filter(k => PROBE_OWNED_CONFIG_KEYS.has(k));
		if (owned.length > 0) return c.json({ error: `read-only: ${owned.join(', ')}` }, 400);
		const invalid = validateConfigPatch(body);
		if (invalid) return c.json({ error: invalid }, 400);
		upsertConfig(db, body as Record<string, string>);
		return c.json({ ok: true });
	});

	// Lists all known disks with their current device path and pool.
	app.get('/config/devices', c => c.json(listDevices(db)));

	// Supports label updates. Pool/device changes require a new pool membership
	// (done server-side on the next poll-loop registerDisk call).
	app.patch('/config/devices/:id', async c => {
		const body = (await c.req.json().catch(() => null)) as { label?: unknown } | null;
		if (body === null) return c.json({ error: 'invalid JSON body' }, 400);
		if (body.label !== undefined) {
			if (typeof body.label !== 'string' || body.label.length > MAX_DEVICE_LABEL_LENGTH) {
				return c.json({ error: `label must be a string of at most ${MAX_DEVICE_LABEL_LENGTH} characters` }, 400);
			}
			updateDeviceLabel(db, c.req.param('id'), body.label);
		}
		return c.json({ ok: true });
	});

	return app;
}
