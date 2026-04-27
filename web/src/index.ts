import { Hono } from 'hono'
import { openDb } from './db/index'
import { ingestRoutes } from './routes/ingest'
import { apiRoutes } from './routes/api'
import { EventStream } from './stream'

const db = openDb(process.env.DB_PATH ?? '/data/spinwatch.db')
const stream = new EventStream()

const app = new Hono()
app.get('/healthz', c => c.text('ok'))
app.route('/ingest', ingestRoutes(db, stream, process.env.INGEST_SECRET))
app.route('/api', apiRoutes(db, stream))

const port = parseInt(process.env.PORT ?? '3000')
console.log(`spinwatch-web listening on :${port}`)

export default { port, fetch: app.fetch }
