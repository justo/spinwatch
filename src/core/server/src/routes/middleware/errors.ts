import type { Context } from 'hono';

// Turns an uncaught route throw into a JSON 500 rather than Hono's default text
// response, so the error shape stays consistent across every endpoint.
export function apiErrorHandler(err: Error, c: Context): Response {
	console.error('api error:', err);
	return c.json({ error: err.message || 'internal error' }, 500);
}
