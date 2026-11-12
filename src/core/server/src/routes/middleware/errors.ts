import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { log } from '../../log';

// The detail goes to the log only: an unexpected error's message can name
// internal paths or carry SQLite's own text (#491).
export function apiErrorHandler(err: Error, c: Context): Response {
	if (err instanceof HTTPException) return err.getResponse();
	log.error('api error', { method: c.req.method, path: c.req.path, err, stack: err.stack });
	return c.json({ error: 'internal error' }, 500);
}
