import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listWakeEventsPage, getWakeEvent, listAttributions } from '../../db/queries/events';
import { getWakeSmbClients } from '../../db/queries/smbSessions';
import { annotateAttributions, annotateWakes } from '../../schedules/annotate';

type WakeRow = Parameters<typeof annotateWakes>[1][number];
type AttributionRow = Parameters<typeof annotateAttributions>[1][number];

export function eventsRoutes(db: Database) {
	const app = new Hono();

	// The body stays a bare array. The next page's cursor rides in `X-Next-Cursor`
	// (absent on the last page) so existing readers of the array keep working.
	app.get('/events', c => {
		const { disk_id, pool, from, to, limit, before } = c.req.query();
		try {
			const page = listWakeEventsPage(db, { disk_id, pool, from, to, limit, before });
			if (page.next) c.header('X-Next-Cursor', page.next);
			return c.json(annotateWakes(db, page.events as WakeRow[]));
		} catch (err) {
			if (err instanceof RangeError) return c.json({ error: err.message }, 400);
			throw err;
		}
	});

	app.get('/events/:id', c => {
		const event = getWakeEvent(db, c.req.param('id'));
		if (!event) return c.json({ error: 'not found' }, 404);
		return c.json(annotateWakes(db, [event as WakeRow])[0]);
	});

	app.get('/events/:id/attributions', c =>
		c.json(annotateAttributions(db, listAttributions(db, c.req.param('id')) as AttributionRow[])),
	);

	app.get('/events/:id/smb', c => {
		if (!getWakeEvent(db, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
		return c.json(getWakeSmbClients(db, c.req.param('id')));
	});

	return app;
}
