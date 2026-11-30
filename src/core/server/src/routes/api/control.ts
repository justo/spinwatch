import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { ProbeHttpError, type ProbeClient } from '../../poller/probe-client';
import { getActiveDevice } from '../../db/queries/disks';
import { log } from '../../log';

export function controlRoutes(db: Database, probe?: ProbeClient | null) {
	const app = new Hono();

	// Puts a drive into standby (spun down) via the probe. Debug / test tool.
	// Device path is looked up from the DB — no user input reaches the shell.
	app.post('/control/sleep/:diskId', async c => {
		const device = getActiveDevice(db, c.req.param('diskId'));
		if (!device) return c.json({ error: 'disk not found or not active' }, 404);

		if (!probe) return c.json({ error: 'probe not configured' }, 503);

		try {
			await probe.sleep(device);
			log.info('standby requested', { device });
			return c.json({ ok: true });
		} catch (e: unknown) {
			const msg = e instanceof Error ? e.message : 'probe unreachable';
			log.warn('standby request failed', { device, err: msg });
			if (e instanceof ProbeHttpError) {
				// A probe refusal (non-ATA drive, unknown device) is the caller's answer; a probe
				// auth failure is ours, and a 401 would read as the browser session expiring.
				const refusal = e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403;
				return c.json({ error: e.body || 'probe sleep failed' }, refusal ? (e.status as 400) : 500);
			}
			return c.json({ error: msg }, 502);
		}
	});

	return app;
}
