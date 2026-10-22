import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listWakeEvents, getWakeEvent, listAttributions } from '../../db/queries/events';
import { getWakeSmbClients } from '../../db/queries/smbSessions';
import { annotateAttributions, annotateWakes } from '../../schedules/annotate';

type WakeRow = Parameters<typeof annotateWakes>[1][number];
type AttributionRow = Parameters<typeof annotateAttributions>[1][number];

export function eventsRoutes(db: Database) {
	const app = new Hono();

	app.get('/events', c => {
		const { disk_id, from, to, limit } = c.req.query();
		return c.json(annotateWakes(db, listWakeEvents(db, { disk_id, from, to, limit }) as WakeRow[]));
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
