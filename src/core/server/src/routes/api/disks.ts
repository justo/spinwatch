import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getDiskById, listActiveDisks, observedStates } from '../../db/queries/disks';
import { getConfig } from '../../db/index';
import { diskAbsenceCutoff } from '../../presence';

export function disksRoutes(db: Database) {
	const app = new Hono();

	app.get('/disks', c => {
		const now = Math.floor(Date.now() / 1000);
		const disks = listActiveDisks(db, diskAbsenceCutoff(getConfig(db), now)) as { id: number }[];
		return c.json(disks.map(d => ({ ...d, observed_states: observedStates(db, d.id, now) })));
	});

	app.get('/disks/:id', c => {
		const disk = getDiskById(db, c.req.param('id'), diskAbsenceCutoff(getConfig(db), Math.floor(Date.now() / 1000)));
		if (!disk) return c.json({ error: 'not found' }, 404);
		return c.json(disk);
	});

	return app;
}
