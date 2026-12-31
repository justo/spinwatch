import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { listPoolStatus } from '../../db/queries/pools';
import { listPoolMonitoring, setPoolMonitored } from '../../db/queries/poolMonitoring';

export function poolsRoutes(db: Database) {
	const app = new Hono();
	app.get('/pools', c => c.json(listPoolStatus(db)));

	app.get('/pools/monitoring', c => c.json(listPoolMonitoring(db)));

	app.put('/pools/monitoring/:pool', async c => {
		const pool = c.req.param('pool');
		const body = await c.req.json<{ monitored?: unknown }>().catch(() => ({}) as { monitored?: unknown });
		if (typeof body.monitored !== 'boolean') return c.json({ error: 'monitored must be a boolean' }, 400);
		const row = listPoolMonitoring(db).find(p => p.pool === pool);
		if (!row) return c.json({ error: `unknown pool: ${pool}` }, 404);
		if (row.state === 'flash_only') return c.json({ error: `${pool} has no spinning drives to monitor` }, 409);
		setPoolMonitored(db, pool, body.monitored, Math.floor(Date.now() / 1000));
		// The whole list: a disabled pool that has since been exported drops out of it on re-enable.
		return c.json(listPoolMonitoring(db));
	});
	return app;
}
