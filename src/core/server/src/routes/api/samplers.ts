import { Hono } from 'hono';
import { ProbeHttpError, type ProbeClient } from '../../poller/probe-client';

// Live-validation samplers (#271) — a thin proxy to the probe, the only half
// with host access. Core holds no gate and caches nothing: the probe registers
// these routes only under SPINWATCH_SAMPLERS=1, so its 404 *is* the disabled
// state, and a cached "enabled" here could offer a button the probe refuses.

const DISABLED = { error: 'samplers are not enabled on the probe' } as const;

// A probe 404 means "not enabled"; anything else is a real fault worth showing.
function relay(e: unknown): { body: object; status: 404 | 502 } {
	if (e instanceof ProbeHttpError && e.status === 404) return { body: DISABLED, status: 404 };
	return { body: { error: e instanceof Error ? e.message : String(e) }, status: 502 };
}

export function samplersRoutes(probe: ProbeClient | null | undefined) {
	const app = new Hono();

	app.get('/samplers', async c => {
		if (!probe) return c.json(DISABLED, 404);
		try {
			return c.json(await probe.samplers());
		} catch (e) {
			const { body, status } = relay(e);
			return c.json(body, status);
		}
	});

	// The id passes through untouched: the probe checks it against its own
	// baked-in registry, and a copy here would be a second source of truth.
	app.post('/samplers/:id/run', async c => {
		if (!probe) return c.json(DISABLED, 404);
		try {
			return c.json(await probe.runSampler(c.req.param('id')));
		} catch (e) {
			if (e instanceof ProbeHttpError && (e.status === 400 || e.status === 404)) {
				return c.json({ error: 'no such sampler' }, e.status);
			}
			const { body, status } = relay(e);
			return c.json(body, status);
		}
	});

	return app;
}
