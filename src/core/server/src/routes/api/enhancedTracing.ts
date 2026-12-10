import { Hono } from 'hono';
import type { EnhancedTracingSync } from '../../enhancedTracing';

export function enhancedTracingRoutes(tracing: EnhancedTracingSync) {
	const app = new Hono();

	app.get('/enhanced-tracing', async c => c.json(await tracing.read()));
	app.put('/enhanced-tracing', async c => {
		const body = await c.req.json<{ enabled?: unknown } | null>().catch(() => null);
		if (typeof body?.enabled !== 'boolean') return c.json({ error: 'enabled must be a boolean' }, 400);
		return c.json(await tracing.save(body.enabled));
	});
	app.delete('/enhanced-tracing', async c => c.json(await tracing.save(null)));

	return app;
}
