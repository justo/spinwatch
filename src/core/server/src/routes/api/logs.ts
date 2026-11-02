import { Hono, type Context } from 'hono';
import type { Database } from 'bun:sqlite';
import { LOG_SERVICES, type LogService } from '@spinwatch/shared';
import type { ProbeClient } from '../../poller/probe-client';
import { parseLogLevel } from '../../log';
import { readLogLevels, saveLogLevel } from '../../logLevels';
import {
	LOG_SOURCES,
	cursorBefore,
	decodeCursor,
	hasLogFiles,
	logDownloadStream,
	parseLogSource,
	readLogEntries,
	type LogSource,
} from '../../logs';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 5000;

// `source` absent or `all` reads both. /probe/logs predates core logging and
// keeps answering for the probe alone.
function sourcesOf(c: Context, fallback: readonly LogSource[]): readonly LogSource[] | null {
	const raw = c.req.query('source');
	if (!raw) return fallback;
	if (raw === 'all') return LOG_SOURCES;
	const source = parseLogSource(raw);
	return source ? [source] : null;
}

export function logsRoutes(db: Database, probe?: ProbeClient | null) {
	const app = new Hono();

	// Newest-first. `cursor` is the previous page's `next_cursor`; `before`
	// (exclusive Unix ms) is the older form. level, search and source all run
	// over the full rotated history, server-side (#96).
	const page = (fallback: readonly LogSource[]) => async (c: Context) => {
		const sources = sourcesOf(c, fallback);
		if (!sources) return c.json({ error: `source must be one of: all, ${LOG_SOURCES.join(', ')}` }, 400);
		const logDir = process.env.LOG_DIR ?? '';
		if (!logDir) return c.json({ entries: [], has_more: false, next_cursor: null });

		const limit = Math.min(parseInt(c.req.query('limit') ?? '', 10) || DEFAULT_LIMIT, MAX_LIMIT);
		const before = parseInt(c.req.query('before') ?? '', 10);
		const cursor = decodeCursor(c.req.query('cursor')) ?? (Number.isFinite(before) ? cursorBefore(before) : null);
		const level = c.req.query('level')?.toLowerCase() || null;
		const search = c.req.query('search') || null;
		return c.json(await readLogEntries(logDir, { limit, cursor, sources, level, search }));
	};

	const download = (fallback: readonly LogSource[]) => (c: Context) => {
		const sources = sourcesOf(c, fallback);
		if (!sources) return c.text('unknown source\n', 400);
		const logDir = process.env.LOG_DIR ?? '';
		if (!logDir) return c.text('no log directory configured\n', 404);
		if (!hasLogFiles(logDir, sources)) return c.text('no log files found\n', 404);

		const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
		const name = sources.length === 1 ? sources[0] : 'spinwatch';
		return new Response(logDownloadStream(logDir, sources), {
			headers: {
				'Content-Type': 'text/plain; charset=utf-8',
				'Content-Disposition': `attachment; filename="${name}-${stamp}.log"`,
			},
		});
	};

	app.get('/logs', page(LOG_SOURCES));
	app.get('/logs/download', download(LOG_SOURCES));
	app.get('/probe/logs', page(['probe']));
	app.get('/probe/logs/download', download(['probe']));

	app.get('/log-levels', async c => c.json(await readLogLevels(db, probe)));

	app.put('/log-levels/:service', async c => {
		const service = c.req.param('service');
		if (!(LOG_SERVICES as readonly string[]).includes(service))
			return c.json({ error: `unknown service: ${service}` }, 404);
		const body = await c.req.json<{ level?: unknown }>().catch(() => ({}) as { level?: unknown });
		const level = typeof body.level === 'string' ? parseLogLevel(body.level) : null;
		if (!level) return c.json({ error: 'level must be one of: debug, info, warn, error' }, 400);
		return c.json(await saveLogLevel(db, probe, service as LogService, level));
	});

	return app;
}
