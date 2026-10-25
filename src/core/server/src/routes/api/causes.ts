import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { CAUSE_SOURCES, type CauseSource } from '@spinwatch/shared';
import { getCauseDetail } from '../../db/queries/causes';
import { causeGuidanceId } from '../../poller/attribution/causes/guidance';
import { guidanceById, guidanceView } from '../../poller/attribution/knowledge/registry';

// Detail for a cause with no identity to key on (#210), which the identity
// routes cannot serve.

const DEFAULT_INSTANCES = 500;
const MAX_INSTANCES = 2000;

export function causesRoutes(db: Database) {
	const app = new Hono();

	app.get('/causes/:source/:name', c => {
		const source = c.req.param('source') as CauseSource;
		if (!(CAUSE_SOURCES as readonly string[]).includes(source)) return c.json({ error: 'unknown source' }, 400);

		// 'file' is excluded above: those have an identity, and /identities/:id.
		// Hono's c.req.param() already URI-decodes the segment — decoding again
		// here throws on a name that legitimately contains a bare '%'.
		const name = c.req.param('name');
		if (name === '') return c.json({ error: 'bad name' }, 400);

		const asked = Number.parseInt(c.req.query('limit') ?? '', 10);
		const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), MAX_INSTANCES) : DEFAULT_INSTANCES;

		const detail = getCauseDetail(db, source, name, limit);
		if (!detail) return c.json({ error: 'not found' }, 404);
		const guidanceId = causeGuidanceId(source, name);
		const guidance = guidanceId ? guidanceById(guidanceId) : undefined;
		return c.json({ ...detail, guidance: guidance ? guidanceView(guidance) : null });
	});

	return app;
}
