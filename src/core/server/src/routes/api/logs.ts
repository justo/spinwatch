import { Hono, type Context } from 'hono';
import type { Database } from 'bun:sqlite';
import { LOG_SERVICES, type LogService } from '@spinwatch/shared';
import type { ProbeClient } from '../../poller/probe-client';
import { parseLogLevel } from '../../log';
import { clearLogLevel, readLogLevels, saveLogLevel } from '../../logLevels';
import {
	cursorBefore,
	decodeCursor,
	hasLogFiles,
	logDownloadStream,
	parseLogService,
	readLogEntries,
} from '../../logs';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 5000;

export function clampLimit(raw: string | undefined): number {
	const n = parseInt(raw ?? '', 10);
	return Number.isFinite(n) ? Math.max(1, Math.min(n, MAX_LIMIT)) : DEFAULT_LIMIT;
}

// `source` absent or `all` reads both. /probe/logs predates core logging and
// keeps answering for the probe alone.
function sourcesOf(c: Context, fallback: readonly LogService[]): readonly LogService[] | null {
	const raw = c.req.query('source');
	if (!raw) return fallback;
	if (raw === 'all') return LOG_SERVICES;
	const source = parseLogService(raw);
	return source ? [source] : null;
}

export function logsRoutes(db: Database, probe?: ProbeClient | null) {
	const app = new Hono();

	// Newest-first. `cursor` is the previous page's `next_cursor`; `before`
	// (exclusive Unix ms) is the older form. Every filter runs server-side (#96).
	const page = (fallback: readonly LogService[]) => async (c: Context) => {
		const sources = sourcesOf(c, fallback);
		if (!sources) return c.json({ error: `source must be one of: all, ${LOG_SERVICES.join(', ')}` }, 400);
		const logDir = process.env.LOG_DIR ?? '';
		if (!logDir) return c.json({ entries: [], has_more: false, next_cursor: null });

		const before = parseInt(c.req.query('before') ?? '', 10);
		const cursor = decodeCursor(c.req.query('cursor')) ?? (Number.isFinite(before) ? cursorBefore(before) : null);
		const level = c.req.query('level')?.toLowerCase() || null;
		const search = c.req.query('search') || null;
		const limit = clampLimit(c.req.query('limit'));
		return c.json(await readLogEntries(logDir, { limit, cursor, sources, level, search }));
	};

	const download = (fallback: readonly LogService[]) => (c: Context) => {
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

	app.get('/logs', page(LOG_SERVICES));
	app.get('/logs/download', download(LOG_SERVICES));
	app.get('/probe/logs', page(['probe']));
	app.get('/probe/logs/download', download(['probe']));

	app.get('/log-levels', async c => c.json(await readLogLevels(db, probe)));

	app.put('/log-levels/:service', async c => {
		const service = parseLogService(c.req.param('service'));
		if (!service) return c.json({ error: `unknown service: ${c.req.param('service')}` }, 404);
		const body = await c.req.json<{ level?: unknown }>().catch(() => ({}) as { level?: unknown });
		const level = typeof body.level === 'string' ? parseLogLevel(body.level) : null;
		if (!level) return c.json({ error: 'level must be one of: debug, info, warn, error' }, 400);
		return c.json(await saveLogLevel(db, probe, service, level));
	});

	// Back to the container's LOG_LEVEL.
	app.delete('/log-levels/:service', async c => {
		const service = parseLogService(c.req.param('service'));
		if (!service) return c.json({ error: `unknown service: ${c.req.param('service')}` }, 404);
		return c.json(await clearLogLevel(db, probe, service));
	});

	return app;
}
