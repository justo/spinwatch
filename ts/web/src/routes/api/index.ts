import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { EventStream } from '../../stream';
import type { ProbeClient } from '../../poller/probe-client';
import { apiErrorHandler } from '../middleware/errors';
import { disksRoutes } from './disks';
import { timelineRoutes } from './timeline';
import { eventsRoutes } from './events';
import { statsRoutes } from './stats';
import { configRoutes } from './config';
import { keysRoutes } from './keys';
import { systemRoutes } from './system';
import { controlRoutes } from './control';
import { logsRoutes } from './logs';
import { debugRoutes } from './debug';
import { streamRoutes } from './stream';
import { alertsRoutes } from './alerts';
import { knowledgeRoutes } from './knowledge';
import { identitiesRoutes } from './identities';

// Browser-facing REST + SSE. Composes the per-domain route modules onto one
// router; mounted at /api by index.ts. Each module owns its endpoints and pulls
// its SQL from the db/queries data layer.
export function apiRoutes(db: Database, stream: EventStream, probe?: ProbeClient | null) {
	const app = new Hono();

	app.onError(apiErrorHandler);

	app.route('/', disksRoutes(db));
	app.route('/', timelineRoutes(db));
	app.route('/', eventsRoutes(db));
	app.route('/', statsRoutes(db));
	app.route('/', configRoutes(db));
	app.route('/', keysRoutes(db));
	app.route('/', systemRoutes(db));
	app.route('/', controlRoutes(db, probe));
	app.route('/', logsRoutes());
	app.route('/', debugRoutes(db));
	app.route('/', streamRoutes(stream));
	app.route('/', alertsRoutes(db, stream));
	app.route('/', knowledgeRoutes(db));
	app.route('/', identitiesRoutes(db));

	return app;
}
