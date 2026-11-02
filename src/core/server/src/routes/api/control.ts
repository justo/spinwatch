import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { ProbeClient } from '../../poller/probe-client';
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
		} catch (e: any) {
			const msg: string = e?.message ?? 'probe unreachable';
			log.warn('standby request failed', { device, err: msg });
			// ProbeClient throws "probe /sleep: status NNN — <body>" for non-OK probe responses.
			const statusMatch = msg.match(/status \d{3}(?: — (.+))?$/);
			if (statusMatch) return c.json({ error: statusMatch[1] || 'probe sleep failed' }, 500);
			return c.json({ error: msg }, 502);
		}
	});

	return app;
}
