import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { queryMemberships, getSessions, queryIoSessions } from '../../db/queries/timeline';
import { queryMaintenanceSpans } from '../../poller/maintenance';
import { withRange, type RangeVars } from '../middleware/range';
import { annotateMaintenance, annotateSessions } from '../../schedules/annotate';

// Timeline tracks. All four take the same [from, to] window supplied by
// withRange, defaulting to the last 24h.
export function timelineRoutes(db: Database) {
	const app = new Hono<{ Variables: RangeVars }>();
	app.use('/coverage', withRange);
	app.use('/memberships', withRange);
	app.use('/activity', withRange);
	app.use('/zfs/maintenance', withRange);

	// Anything outside a session is real downtime, which the timeline renders as
	// a gap rather than extending the last known state across it.
	app.get('/coverage', c => {
		const { from, to } = c.get('range');
		return c.json(getSessions(db, from, to));
	});

	// Attributes each disk's state segments to the pool it was actually in at
	// that time (#61).
	app.get('/memberships', c => {
		const { from, to } = c.get('range');
		return c.json(queryMemberships(db, from, to));
	});

	// ZFS maintenance spans (#210). Separate from /activity because the two are
	// separate models — maintenance has no process identity — but the UI merges
	// them into one lane of bars, since "what kept my disk awake" is one question
	// whether the answer was a process or the kernel.
	//
	// Namespaced under /zfs to stay clear of /maintenance/*, which is database
	// export/import/reset (#202). Different methods, so nothing collided — but a
	// GET and a POST family sharing a prefix while meaning unrelated things is a
	// trap for whoever reads the route table next.
	app.get('/zfs/maintenance', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(annotateMaintenance(db, queryMaintenanceSpans(db, { pool, from, to })));
	});

	// Continuous IO attribution sessions (#84): ranged intervals of activity by
	// one identity (process + container + pool), optionally scoped to a pool.
	// Empty unless the feature is enabled.
	app.get('/activity', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(annotateSessions(db, queryIoSessions(db, { pool, from, to })));
	});

	return app;
}
