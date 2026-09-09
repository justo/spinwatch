import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getCauseDetail, type CauseSource } from '../../db/queries/causes';

// Detail for a cause with no process behind it (#210). The identity routes
// cannot serve these — there is no identity — but the question is the same one,
// so the same page asks it here.

const SOURCES: CauseSource[] = ['zfs', 'txg', 'journal'];
const DEFAULT_INSTANCES = 500;
const MAX_INSTANCES = 2000;

export function causesRoutes(db: Database) {
	const app = new Hono();

	app.get('/causes/:source/:name', c => {
		const source = c.req.param('source') as CauseSource;
		if (!SOURCES.includes(source)) return c.json({ error: 'unknown source' }, 400);

		// 'file' causes are excluded by the source list above: those have an
		// identity and belong to /identities/:id, which knows far more about them.
		const name = decodeURIComponent(c.req.param('name'));
		if (name === '') return c.json({ error: 'bad name' }, 400);

		const asked = Number.parseInt(c.req.query('limit') ?? '', 10);
		const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), MAX_INSTANCES) : DEFAULT_INSTANCES;

		const detail = getCauseDetail(db, source, name, limit);
		if (!detail) return c.json({ error: 'not found' }, 404);
		return c.json(detail);
	});

	return app;
}
