import { Hono } from 'hono';

// Live-validation samplers (#271) — a thin proxy to `spinwatch-devtools`. The
// gate is that service's existence, not a flag: no service, no SAMPLER_SOCKET,
// so these 404 and the UI omits the page.

const DISABLED = { error: 'the devtools service is not deployed' } as const;

export type Sampler = {
	id: string;
	group: 'pending' | 'kept';
	title: string;
	issue: number;
	wakes_drives: boolean;
	why: string;
};

export type SamplerRun = Sampler & { output: string; error?: string; duration_ms: number };

// Read per request rather than captured at startup: the socket appears when the
// operator deploys the service, and core must not need a restart to notice.
function socketPath(): string | null {
	return process.env.SAMPLER_SOCKET || null;
}

async function call(path: string, method: 'GET' | 'POST'): Promise<Response> {
	const socket = socketPath();
	if (!socket) throw new Error('no socket');
	// A sampler may walk every drive, so the budget is far longer than the poll
	// loop's — this is never on the wake path.
	return fetch(`http://localhost${path}`, { method, unix: socket, signal: AbortSignal.timeout(180_000) });
}

export function samplersRoutes() {
	const app = new Hono();

	app.get('/samplers', async c => {
		if (!socketPath()) return c.json(DISABLED, 404);
		try {
			const resp = await call('/samplers', 'GET');
			if (!resp.ok) return c.json(DISABLED, 404);
			return c.json((await resp.json()) as Sampler[]);
		} catch (e) {
			return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
		}
	});

	// The id passes through untouched: devtools checks it against its own
	// baked-in registry, and a copy here would be a second source of truth.
	app.post('/samplers/:id/run', async c => {
		if (!socketPath()) return c.json(DISABLED, 404);
		try {
			const resp = await call(`/samplers/${encodeURIComponent(c.req.param('id'))}/run`, 'POST');
			if (resp.status === 400 || resp.status === 404) return c.json({ error: 'no such sampler' }, resp.status);
			if (!resp.ok) return c.json({ error: `devtools returned ${resp.status}` }, 502);
			return c.json((await resp.json()) as SamplerRun);
		} catch (e) {
			return c.json({ error: e instanceof Error ? e.message : String(e) }, 502);
		}
	});

	return app;
}
