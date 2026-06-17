import { createMiddleware } from 'hono/factory'

// A resolved [from, to] time window in Unix seconds.
export type Range = { from: number; to: number }

// Hono Variables contributed by withRange — let route files type their app as
// `new Hono<{ Variables: RangeVars }>()` to read `c.get('range')` type-safely.
export type RangeVars = { range: Range }

// withRange parses `from`/`to` query params (Unix seconds) and stashes the
// resolved window on the context as `range`. Both default to the last 24h, the
// convention shared by /coverage, /memberships and /activity.
export const withRange = createMiddleware<{ Variables: RangeVars }>(async (c, next) => {
  const now = Math.floor(Date.now() / 1000)
  const from = parseInt(c.req.query('from') ?? String(now - 24 * 3600), 10)
  const to   = parseInt(c.req.query('to')   ?? String(now), 10)
  c.set('range', { from, to })
  await next()
})
