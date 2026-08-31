import { createMiddleware } from 'hono/factory';

// A resolved time window in Unix seconds.
export type Range = { from: number; to: number };

// Route files type their app as `new Hono<{ Variables: RangeVars }>()` to read
// `c.get('range')` type-safely.
export type RangeVars = { range: Range };

// Parses `from`/`to` query params, both defaulting to the last 24h.
export const withRange = createMiddleware<{ Variables: RangeVars }>(async (c, next) => {
	const now = Math.floor(Date.now() / 1000);
	const DAY_SECONDS = 24 * 3600;
	const from = parseInt(c.req.query('from') ?? String(now - DAY_SECONDS), 10);
	const to = parseInt(c.req.query('to') ?? String(now), 10);
	c.set('range', { from, to });
	await next();
});
