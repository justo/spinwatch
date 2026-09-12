import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listActiveDisks, getDiskById, queryDiskStates } from '../../db/queries/disks';
import { getConfig } from '../../db/index';
import { diskAbsenceCutoff } from '../../presence';

export function disksRoutes(db: Database) {
	const app = new Hono();

	app.get('/disks', c => c.json(listActiveDisks(db, diskAbsenceCutoff(getConfig(db), Math.floor(Date.now() / 1000)))));

	app.get('/disks/:id', c => {
		const disk = getDiskById(db, c.req.param('id'), diskAbsenceCutoff(getConfig(db), Math.floor(Date.now() / 1000)));
		if (!disk) return c.json({ error: 'not found' }, 404);
		return c.json(disk);
	});

	// State history, newest-first. When `from` is given, the response also carries
	// the most recent transition *before* the window as an anchor, so a window
	// with no transitions (an always-spinning drive) still renders. See #61.
	app.get('/disks/:id/states', c => {
		const { from, to, limit } = c.req.query();
		const num = (v: string | undefined) => (v === undefined ? undefined : parseInt(v, 10));
		const rows = queryDiskStates(db, parseInt(c.req.param('id'), 10), {
			from: num(from),
			to: num(to),
			limit: num(limit) ?? 200,
		});
		return c.json(rows);
	});

	return app;
}
