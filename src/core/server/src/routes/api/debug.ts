import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { dumpTables } from '../../db/queries/debug';
import type { AuthConfig } from '../../auth';
import type { CaptureHealthHub } from '../../captureHealth';
import { sseResponse } from './stream';

export function debugRoutes(db: Database, captureHealth: CaptureHealthHub, auth?: AuthConfig) {
	const app = new Hono();

	app.get('/debug', c => c.json(dumpTables(db)));
	app.get('/debug/capture', c => sseResponse(c, send => captureHealth.subscribe(send), auth));

	return app;
}
