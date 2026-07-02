import type { Context } from 'hono';

// onError handler for the API: any uncaught throw from a route becomes a JSON
// 500 with the error message, instead of Hono's default text response. Mounted
// on the api router so the shape stays consistent across endpoints.
export function apiErrorHandler(err: Error, c: Context): Response {
	console.error('api error:', err);
	return c.json({ error: err.message || 'internal error' }, 500);
}
