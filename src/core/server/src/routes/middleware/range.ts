import { createMiddleware } from 'hono/factory';

// A resolved time window in Unix seconds.
export type Range = { from: number; to: number };

// Route files type their app as `new Hono<{ Variables: RangeVars }>()` to read
// `c.get('range')` type-safely.
export type RangeVars = { range: Range };

// Parses `from`/`to` query params; a missing or unparseable one defaults to the last 24h.
export const withRange = createMiddleware<{ Variables: RangeVars }>(async (c, next) => {
	const now = Math.floor(Date.now() / 1000);
	const DAY_SECONDS = 24 * 3600;
	const from = parseSeconds(c.req.query('from'), now - DAY_SECONDS);
	const to = parseSeconds(c.req.query('to'), now);
	c.set('range', { from, to });
	await next();
});

function parseSeconds(raw: string | undefined, fallback: number): number {
	const n = parseInt(raw ?? '', 10);
	return Number.isFinite(n) ? n : fallback;
}
