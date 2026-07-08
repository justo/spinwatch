import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { EventStream } from '../../stream';
import { ackAlert } from '../../db';
import { listAlerts, alertCounts, getAlert } from '../../db/queries/alerts';

// Alerts API. GET returns the active alerts plus a count summary for the panel
// header; POST /:id/ack acknowledges one. Cleared history is opt-in via
// ?include=cleared. The alerts engine (poller/alerts) is what raises/clears;
// these routes are read + ack only.
export function alertsRoutes(db: Database, stream?: EventStream) {
	const app = new Hono();

	app.get('/alerts', c => {
		const includeCleared = c.req.query('include') === 'cleared';
		return c.json({ alerts: listAlerts(db, { includeCleared }), counts: alertCounts(db) });
	});

	app.post('/alerts/:id/ack', c => {
		const id = Number(c.req.param('id'));
		if (!Number.isInteger(id)) return c.json({ error: 'invalid id' }, 400);
		const ok = ackAlert(db, id);
		if (ok && stream) {
			const a = getAlert(db, id);
			if (a) stream.emit('alert', a);
		}
		return c.json({ ok });
	});

	return app;
}
