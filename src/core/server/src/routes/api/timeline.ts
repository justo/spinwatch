import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { queryMemberships, getSessions } from '../../db/queries/timeline';
import { queryMaintenanceSpans } from '../../poller/maintenance';
import { withRange, type RangeVars } from '../middleware/range';
import { annotateMaintenance } from '../../schedules/annotate';
import { queryActivity } from '../../timeline/activity';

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

	// ZFS maintenance spans alone (#210); /activity serves them alongside everything
	// else. Under /zfs to stay clear of /maintenance/*, which is database export (#202).
	app.get('/zfs/maintenance', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(annotateMaintenance(db, queryMaintenanceSpans(db, { pool, from, to })));
	});

	// Everything the activity lane draws, discriminated on `type`: IO sessions
	// (#84), maintenance spans (#210), and every wake cause neither of them carries.
	app.get('/activity', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(queryActivity(db, { pool, from, to }));
	});

	return app;
}
