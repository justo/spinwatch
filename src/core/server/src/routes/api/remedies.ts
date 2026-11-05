import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { remedyInputs } from '../../remedies/context';
import { buildSystemChanges } from '../../remedies/view';

// System changes (#426): read-only. Nothing here changes the NAS; the managed path is #430.
export function remedyRoutes(db: Database, pollIntervalSeconds?: () => number) {
	const app = new Hono();
	app.get('/remedies', c =>
		c.json(buildSystemChanges(remedyInputs(db, Math.floor(Date.now() / 1000), pollIntervalSeconds?.()))),
	);
	return app;
}
