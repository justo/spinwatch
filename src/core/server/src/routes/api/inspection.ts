import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { buildSleepInspection } from '../../inspection';

// Sleep inspection (#220): every advice input per pool and drive, built or not.
export function inspectionRoutes(db: Database) {
	const app = new Hono();
	app.get('/inspection', c => c.json(buildSleepInspection(db)));
	return app;
}
