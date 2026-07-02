import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import { getStats, getCauses } from '../../db/queries/stats'

export function statsRoutes(db: Database) {
  const app = new Hono()

  app.get('/stats', (c) => c.json(getStats(db)))

  // Top wake causes over a named range; drives the dashboard's Wake Causes card.
  app.get('/stats/causes', (c) => c.json(getCauses(db, c.req.query('range') ?? '24h')))

  return app
}
