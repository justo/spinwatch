import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { queryMemberships, getSessions, queryIoSessions } from '../../db/queries/timeline';
import { queryMaintenanceSpans } from '../../poller/maintenance';
import { withRange, type RangeVars } from '../middleware/range';

// Timeline tracks: daemon coverage, pool memberships, and IO activity. All three
// take the same [from, to] window (default last 24h), supplied by withRange.
export function timelineRoutes(db: Database) {
	const app = new Hono<{ Variables: RangeVars }>();
	app.use('/coverage', withRange);
	app.use('/memberships', withRange);
	app.use('/activity', withRange);
	app.use('/zfs/maintenance', withRange);

	// Daemon coverage: sessions overlapping [from, to]. Anything outside a session
	// is real downtime and the timeline renders it as a gap rather than extending
	// the last known state across it.
	app.get('/coverage', c => {
		const { from, to } = c.get('range');
		return c.json(getSessions(db, from, to));
	});

	// Pool membership intervals overlapping [from, to], used to attribute each
	// disk's state segments to the pool it was actually in at that time. #61
	app.get('/memberships', c => {
		const { from, to } = c.get('range');
		return c.json(queryMemberships(db, from, to));
	});

	// Continuous IO attribution sessions (#84): ranged intervals of activity by one
	// identity (process + container + pool), overlapping [from, to], optionally
	// scoped to one pool. Empty unless the feature is enabled.
	// ZFS maintenance spans (#210). A separate route from /activity because the
	// two are separate models — maintenance has no process identity — but the UI
	// merges them into one lane of bars, because "what kept my disk awake" is one
	// question regardless of whether the answer was a process or the kernel.
	//
	// Namespaced under /zfs to stay clear of /maintenance/*, which is database
	// export/import/reset (#202). Different methods, so nothing collided — but a
	// GET and a POST family sharing a prefix while meaning unrelated things is a
	// trap for whoever reads the route table next.
	app.get('/zfs/maintenance', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(queryMaintenanceSpans(db, { pool, from, to }));
	});

	app.get('/activity', c => {
		const { from, to } = c.get('range');
		const pool = c.req.query('pool') ?? null;
		return c.json(queryIoSessions(db, { pool, from, to }));
	});

	return app;
}
