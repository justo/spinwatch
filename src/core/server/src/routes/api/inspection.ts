import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { loadSleepInspection } from '../../inspection';

// Sleep inspection (#220): every advice input per pool and drive, built or not.
export function inspectionRoutes(db: Database, pollIntervalSeconds?: () => number) {
	const app = new Hono();
	app.get('/inspection', async c =>
		c.json(await loadSleepInspection(db, undefined, { pollIntervalSeconds: pollIntervalSeconds?.() })),
	);
	return app;
}
