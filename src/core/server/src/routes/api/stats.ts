import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getStats, getCauses } from '../../db/queries/stats';
import { withRange, type RangeVars } from '../middleware/range';

export function statsRoutes(db: Database) {
	const app = new Hono<{ Variables: RangeVars }>();

	app.get('/stats', c => c.json(getStats(db)));

	// Top wake causes over from/to; the dashboard's Wake Causes card passes the
	// timeline's visible window.
	app.use('/stats/causes', withRange);
	app.get('/stats/causes', c => {
		const { from, to } = c.get('range');
		return c.json(getCauses(db, from, to));
	});

	return app;
}
