import { Hono } from 'hono';
import type { AuthConfig } from '../../auth';
import type { CaptureHealthHub } from '../../captureHealth';
import { sseResponse } from './stream';

export function debugRoutes(captureHealth: CaptureHealthHub, auth?: AuthConfig) {
	const app = new Hono();

	app.get('/debug/capture', c => sseResponse(c, send => captureHealth.subscribe(send), auth));

	return app;
}
