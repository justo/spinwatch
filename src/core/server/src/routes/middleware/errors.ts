import type { Context } from 'hono';
import { log } from '../../log';

// Turns an uncaught route throw into a JSON 500 rather than Hono's default text
// response, so the error shape stays consistent across every endpoint.
export function apiErrorHandler(err: Error, c: Context): Response {
	log.error('api error', { method: c.req.method, path: c.req.path, err, stack: err.stack });
	return c.json({ error: err.message || 'internal error' }, 500);
}
