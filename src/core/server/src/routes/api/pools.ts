import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listPoolStatus } from '../../db/queries/pools';

// Pool-level ZFS state (#209) — the pool's own `state:` line and zpool's prose;
// the per-drive reading lives on /disks.
//
// Deliberately not derived from the member drives: a pool rebuilding after a
// fault reads ONLINE at every leaf while the pool itself is DEGRADED, so a
// rollup would report it healthy at exactly the moment #209 exists to catch.
export function poolsRoutes(db: Database) {
	const app = new Hono();
	app.get('/pools', c => c.json(listPoolStatus(db)));
	return app;
}
