import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import { listWakeEvents, getWakeEvent, listAttributions } from '../../db/queries/events'

export function eventsRoutes(db: Database) {
  const app = new Hono()

  app.get('/events', (c) => {
    const { disk_id, from, to, limit } = c.req.query()
    return c.json(listWakeEvents(db, { disk_id, from, to, limit }))
  })

  app.get('/events/:id', (c) => {
    const event = getWakeEvent(db, c.req.param('id'))
    if (!event) return c.json({ error: 'not found' }, 404)
    return c.json(event)
  })

  app.get('/events/:id/attributions', (c) => c.json(listAttributions(db, c.req.param('id'))))

  return app
}
