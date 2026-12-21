import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';

export function debugRoutes(_db: Database) {
	const app = new Hono();

	return app;
}
