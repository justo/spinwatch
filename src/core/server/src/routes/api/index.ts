import type { PendingWake } from '../../poller/loop/wakeProgress';
import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { EventStream } from '../../stream';
import type { ProbeClient } from '../../poller/probe-client';
import type { AuthConfig } from '../../auth';
import { apiErrorHandler } from '../middleware/errors';
import { disksRoutes } from './disks';
import { poolsRoutes } from './pools';
import { timelineRoutes } from './timeline';
import { eventsRoutes } from './events';
import { statsRoutes } from './stats';
import { configRoutes } from './config';
import { keysRoutes } from './keys';
import { systemRoutes } from './system';
import { controlRoutes } from './control';
import { logsRoutes } from './logs';
import { EnhancedTracingSync } from '../../enhancedTracing';
import { enhancedTracingRoutes } from './enhancedTracing';
import { debugRoutes } from './debug';
import { CaptureHealthHub } from '../../captureHealth';
import { streamRoutes } from './stream';
import { alertsRoutes } from './alerts';
import { knowledgeRoutes } from './knowledge';
import { causesRoutes } from './causes';
import { identitiesRoutes } from './identities';
import { maintenanceRoutes } from './maintenance';
import { platformRoutes } from './platform';
import { inspectionRoutes } from './inspection';
import { remedyRoutes } from './remedies';
import { driveSettingsRoutes } from './driveSettings';
import { changesRoutes } from './changes';
import { powerRoutes } from './power';
import { preferencesRoutes } from './preferences';
import { diagnosticsRoutes } from './diagnostics';

// Browser-facing REST + SSE. Composes the per-domain route modules onto one
// router; mounted at /api by index.ts. Each module owns its endpoints and pulls
// its SQL from the db/queries data layer.
//
// `auth` is optional so tests can mount the router without an auth config; the
// maintenance routes refuse to run without one, which is the
// intended behaviour rather than a gap — see routes/api/maintenance.ts.
export function apiRoutes(
	db: Database,
	stream: EventStream,
	probe?: ProbeClient | null,
	auth?: AuthConfig,
	onDatabaseReplaced?: () => void,
	// The poller's effective interval; absent, readers fall back to the stored setting.
	pollIntervalSeconds?: () => number,
	enhancedTracing = new EnhancedTracingSync(db, probe),
	captureHealth = new CaptureHealthHub(probe),
	pendingWake?: PendingWake,
) {
	const app = new Hono();

	app.onError(apiErrorHandler);

	app.route('/', disksRoutes(db));
	app.route('/', powerRoutes(db));
	app.route('/', poolsRoutes(db));
	app.route('/', timelineRoutes(db, pollIntervalSeconds, pendingWake));
	app.route('/', eventsRoutes(db));
	app.route('/', statsRoutes(db));
	app.route('/', configRoutes(db));
	app.route('/', keysRoutes(db));
	app.route('/', systemRoutes(db));
	app.route('/', controlRoutes(db, probe));
	app.route('/', logsRoutes(db, probe));
	app.route('/', enhancedTracingRoutes(enhancedTracing));
	app.route('/', debugRoutes(captureHealth, auth));
	app.route('/', streamRoutes(stream, auth));
	app.route('/', alertsRoutes(db, stream));
	app.route('/', knowledgeRoutes(db));
	app.route('/', identitiesRoutes(db));
	app.route('/', causesRoutes(db));
	app.route('/', maintenanceRoutes(db, onDatabaseReplaced));
	app.route('/', platformRoutes(db, probe));
	app.route('/', inspectionRoutes(db, pollIntervalSeconds));
	app.route('/', remedyRoutes(db, pollIntervalSeconds, probe));
	app.route('/', driveSettingsRoutes(db, probe));
	app.route('/', changesRoutes(db));
	app.route('/', preferencesRoutes(db));
	app.route('/', diagnosticsRoutes(db));

	return app;
}
