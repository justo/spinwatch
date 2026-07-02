import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { dumpTables } from '../../db/queries/debug';

export function debugRoutes(db: Database) {
	const app = new Hono();

	app.get('/debug', c => c.json(dumpTables(db)));

	return app;
}
