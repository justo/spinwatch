import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listPoolStatus } from '../../db/queries/pools';

// Pool-level ZFS state (#209). The per-drive reading lives on /disks; this is
// the pool's own `state:` line plus the prose zpool writes to explain it, which
// is what the pool panel tints and labels from.
//
// Deliberately not derived from the member drives. A pool rebuilding after a
// fault reads ONLINE at every leaf while the pool itself is DEGRADED, and a
// rollup computed from leaves would report the pool healthy at exactly that
// moment — the failure mode #209 exists to close.
export function poolsRoutes(db: Database) {
	const app = new Hono();
	app.get('/pools', c => c.json(listPoolStatus(db)));
	return app;
}
