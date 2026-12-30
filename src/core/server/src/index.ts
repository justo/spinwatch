import { Hono } from 'hono';
import { serveStatic } from '@hono/bun';
import { openDb } from './db';
import { NewerSchemaError, PreMigrateBackupError } from './db/premigrate';
import { apiRoutes } from './routes/api';
import { EnhancedTracingSync } from './enhancedTracing';
import { CaptureFeedStats, CaptureHealthHub } from './captureHealth';
import { apiErrorHandler } from './routes/middleware/errors';
import { apiBodyLimit, originGuard, securityHeaders } from './routes/middleware/hardening';
import { authRoutes } from './routes/auth';
import { initAuth, authMiddleware } from './auth';
import { bootstrapAdminAccount } from './auth/bootstrap';
import { setupRoutes } from './routes/setup';
import { getAdminAccount } from './db/queries/adminAccount';
import { verifyApiKey } from './db/queries/apiKeys';
import { getOrCreateSessionSecret } from './db/queries/authState';
import { recordAppVersion } from './db/queries/changeMarkers';
import { sessionStore } from './db/queries/sessions';
import { EventStream } from './stream';
import { probeClientFromEnv } from './poller/probe-client';
import { startPoller, type PollerHandle } from './poller/loop';
import { readConfig } from './poller/loop/config';
import { runKbBackfillOnBoot } from './poller/attribution/knowledge/backfill';
import { rederiveTiersIfStale } from './db/tierRederive';
import { configureLogging, log } from './log';
import { serveCore, tlsFilesFromEnv } from './tls';
import { afterDatabaseReplaced, applyStoredCoreLevel } from './logLevels';

configureLogging();
// Read before anything else so a half-set pair fails the boot, not the first request.
const tls = tlsFilesFromEnv();
let db: ReturnType<typeof openDb>;
try {
	db = openDb(process.env.DB_PATH ?? '/data/spinwatch.db');
} catch (e) {
	if (e instanceof NewerSchemaError || e instanceof PreMigrateBackupError) log.error(e.message);
	else
		log.error('database could not be opened or upgraded', {
			err: e instanceof Error ? (e.stack ?? e.message) : String(e),
		});
	process.exit(1);
}
// A level saved in Settings outranks LOG_LEVEL (#400).
applyStoredCoreLevel(db);
const stream = new EventStream();

// Re-match stored identities when the knowledge base has changed since the last
// boot (#78). A no-op on almost every start — the KB only moves when a new build
// is deployed — and bounded by identity count, not history size, so it stays
// inline rather than needing to be backgrounded.
runKbBackfillOnBoot(db, log);
rederiveTiersIfStale(db, log);

const probe = probeClientFromEnv();
const enhancedTracing = new EnhancedTracingSync(db, probe);
const captureFeed = new CaptureFeedStats();
// Hoisted so the API can notify the loop when database maintenance replaces the
// database underneath it; null when there's no probe and no loop to notify.
let poller: PollerHandle | null = null;
if (probe) {
	const overrideRaw = process.env.POLL_INTERVAL_SECONDS;
	const override = overrideRaw ? parseInt(overrideRaw, 10) : 0;
	const handle = startPoller({
		db,
		stream,
		probe,
		enhancedTracing,
		captureFeed,
		intervalOverrideSeconds: Number.isFinite(override) && override > 0 ? override : undefined,
	});
	const shutdown = async () => {
		await handle.stop();
		process.exit(0);
	};
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);
	poller = handle;
	log.info('poller wired to probe', { transport: probe.describe() });
} else {
	log.warn('PROBE_SOCKET / PROBE_TCP_URL not set; poll loop disabled (read-only mode)');
}

// Before the app exists: AUTH_RESET, then the first-boot admin seed (#243).
await bootstrapAdminAccount(db, process.env);

// Fall back to a DB-persisted signing secret when AUTH_SECRET isn't set, so
// logins survive restarts and redeploys out of the box.
const auth = await initAuth(process.env, {
	loadPersistedSecret: () => getOrCreateSessionSecret(db),
	loadAccount: () => getAdminAccount(db),
	sessions: sessionStore(db),
	tls: tls !== null,
});
// Accept DB-backed API keys (minted from Settings) in addition to the static
// API_TOKEN. Neither reaches the app before an admin exists (#243).
auth.verifyApiKey = token => verifyApiKey(db, token);

const app = new Hono();
app.onError(apiErrorHandler);
app.use('*', securityHeaders());
app.get('/health', c => c.text('ok'));
// Ahead of the auth and setup routes, which take writes too.
app.use('/api/*', originGuard());
app.use('/api/*', apiBodyLimit());
// Auth and setup endpoints are public; everything else under /api requires a
// session or API token.
app.route('/api/auth', authRoutes(auth, db));
// Public until the instance is claimed, and 409 afterwards.
app.route('/api/setup', setupRoutes(db, auth));
app.use('/api/*', authMiddleware(auth));
app.route(
	'/api',
	apiRoutes(
		db,
		stream,
		probe,
		auth,
		afterDatabaseReplaced(db, () => {
			try {
				rederiveTiersIfStale(db, log);
			} finally {
				poller?.renewSession();
			}
		}),
		() => poller?.pollIntervalSeconds() ?? readConfig(db).pollIntervalSeconds,
		enhancedTracing,
		new CaptureHealthHub(probe, captureFeed),
		session => poller?.pendingWake(session),
	),
);
// Static SPA assets stay public so the login page itself can load; the app
// gates its own data behind /api/auth/status.
app.use(
	'*',
	serveStatic({
		root: './public',
		// Vite hashes these names. A missing one falls through to index.html, which must not be cached.
		onFound: (_path, c) => {
			if (c.req.path.startsWith('/assets/')) c.header('Cache-Control', 'public, max-age=31536000, immutable');
		},
	}),
);
// SPA fallback: serve index.html for any unmatched GET (browser navigation)
app.get('*', () => new Response(Bun.file('./public/index.html')));

const port = parseInt(process.env.PORT ?? '3000');
const server = await serveCore({ port, fetch: (req, srv) => app.fetch(req, srv), tls });
recordAppVersion(db, process.env.SPINWATCH_VERSION);
log.info('spinwatch-core listening', { port, scheme: server.scheme });
