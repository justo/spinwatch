import type { PendingWake } from '../../poller/loop/wakeProgress';
import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { queryMemberships, queryWakes } from '../../db/queries/timeline';
import { queryMaintenanceSpans } from '../../poller/maintenance';
import { withRange, type RangeVars } from '../middleware/range';
import { annotateMaintenance } from '../../schedules/annotate';
import { queryActivity } from '../../timeline/activity';
import { queryPlatterIo } from '../../db/queries/platterIo';
import { readConfig } from '../../poller/loop/config';
import { queryStateTiles, STATE_CODES } from '../../timeline/states';
import { dataEpoch } from '../../timeline/epoch';
import type { TimelineStatesResponse } from '@spinwatch/shared';

const MAX_TILES = 32;
const MAX_DISKS = 64;
const SETTLE_MARGIN_SECONDS = 300;

type Parsed<T> = { ok: T } | { error: string };

const wholeNumber = (raw: string | undefined): number | null =>
	raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : null;

function parseStatesQuery(
	q: Record<string, string | undefined>,
): Parsed<{ diskIds: number[]; from: number; to: number; tile: number }> {
	const ids = (q.disks ?? '').split(',').map(wholeNumber);
	if (ids.length === 0 || ids.some(id => id === null || id === 0)) return { error: 'disks: comma-separated disk ids' };
	const diskIds = [...new Set(ids as number[])];
	if (diskIds.length > MAX_DISKS) return { error: `disks: at most ${MAX_DISKS}` };
	const tile = wholeNumber(q.tile);
	if (tile === null || tile < 300 || tile > 604_800 || tile % 60 !== 0)
		return { error: 'tile: whole minutes, 300 to 604800 seconds' };
	const from = wholeNumber(q.from);
	const to = wholeNumber(q.to);
	if (from === null || to === null || from % tile !== 0 || to % tile !== 0)
		return { error: 'from, to: epoch seconds aligned to tile' };
	if (to <= from || (to - from) / tile > MAX_TILES) return { error: `from, to: 1 to ${MAX_TILES} tiles` };
	return { ok: { diskIds, from, to, tile } };
}

// Timeline tracks. The windowed ones take the same [from, to] window supplied by
// withRange, defaulting to the last 24h; /timeline/states takes tile-aligned bounds.
export function timelineRoutes(db: Database, pollIntervalSeconds?: () => number, pendingWake?: PendingWake) {
	const app = new Hono<{ Variables: RangeVars }>();
	app.use('/memberships', withRange);
	app.use('/activity', withRange);
	app.use('/zfs/maintenance', withRange);
	app.use('/platter-io', withRange);
	app.use('/timeline/wakes', withRange);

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
		return c.json(queryActivity(db, { pool, from, to }, pendingWake));
	});

	// Every drive's completed platter I/O (#402), host-wide: diskstats
	// knows drives, not pools. A step a drive is absent from was not sampled.
	app.get('/platter-io', c => {
		const span = parseInt(c.req.query('span') ?? '', 10);
		return c.json(queryPlatterIo(db, { ...c.get('range'), span: Number.isFinite(span) ? span : undefined }));
	});

	// The wakes the panels count: the same events the Power page counts.
	app.get('/timeline/wakes', c => {
		const { from, to } = c.get('range');
		return c.json(queryWakes(db, from, to));
	});

	// Drive power history as fixed tiles (#462), collapsed to drawn states, each tile
	// carrying the state in force at its start and its own coverage.
	app.get('/timeline/states', c => {
		const parsed = parseStatesQuery(c.req.query());
		if ('error' in parsed) return c.json({ error: `invalid ${parsed.error}` }, 400);
		const now = Math.floor(Date.now() / 1000);
		const poll = pollIntervalSeconds?.() ?? readConfig(db).pollIntervalSeconds;
		const body: TimelineStatesResponse = {
			epoch: dataEpoch(),
			now,
			settled_to: now - poll - SETTLE_MARGIN_SECONDS,
			tile: parsed.ok.tile,
			states: STATE_CODES,
			tiles: queryStateTiles(db, parsed.ok, { now, graceSeconds: 2 * poll }),
		};
		return c.json(body);
	});

	return app;
}
