import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import { getSessions, queryIoSessions } from '../../db'
import { queryMemberships } from '../../db/queries/timeline'
import { withRange, type RangeVars } from '../middleware/range'

// Timeline tracks: daemon coverage, pool memberships, and IO activity. All three
// take the same [from, to] window (default last 24h), supplied by withRange.
export function timelineRoutes(db: Database) {
  const app = new Hono<{ Variables: RangeVars }>()
  app.use('/coverage', withRange)
  app.use('/memberships', withRange)
  app.use('/activity', withRange)

  // Daemon coverage: sessions overlapping [from, to]. Anything outside a session
  // is real downtime and the timeline renders it as a gap rather than extending
  // the last known state across it.
  app.get('/coverage', c => {
    const { from, to } = c.get('range')
    return c.json(getSessions(db, from, to))
  })

  // Pool membership intervals overlapping [from, to], used to attribute each
  // disk's state segments to the pool it was actually in at that time. #61
  app.get('/memberships', c => {
    const { from, to } = c.get('range')
    return c.json(queryMemberships(db, from, to))
  })

  // Continuous IO attribution sessions (#84): ranged intervals of activity by one
  // identity (process + container + pool), overlapping [from, to], optionally
  // scoped to one pool. Empty unless the feature is enabled.
  app.get('/activity', c => {
    const { from, to } = c.get('range')
    const pool = c.req.query('pool') ?? null
    return c.json(queryIoSessions(db, { pool, from, to }))
  })

  return app
}
