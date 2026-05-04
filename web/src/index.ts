import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { openDb } from './db'
import { ingestRoutes } from './routes/ingest'
import { apiRoutes } from './routes/api'
import { EventStream } from './stream'

const db = openDb(process.env.DB_PATH ?? '/data/spinwatch.db')
const stream = new EventStream()

const app = new Hono()
app.get('/health', c => c.text('ok'))
app.route('/ingest', ingestRoutes(db, stream, process.env.INGEST_SECRET))
app.route('/api', apiRoutes(db, stream, process.env.SMARTCTL_SOCKET))
app.use('*', serveStatic({ root: './public' }))
// SPA fallback: serve index.html for any unmatched GET (browser navigation)
app.get('*', c => new Response(Bun.file('./public/index.html')))

const port = parseInt(process.env.PORT ?? '3000')
console.log(`spinwatch-web listening on :${port}`)

export default { port, fetch: app.fetch }
