import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import type { NewOperatorMarker } from '@spinwatch/shared';
import { compareAroundMarker } from '../../changes/load';
import {
	deleteOperatorMarker,
	getMarker,
	listMarkers,
	operatorScope,
	recordMarker,
} from '../../db/queries/changeMarkers';
import { DAY } from '../../changes/comparison';

const MAX_LABEL = 200;
// A marker is for a change already made; a little skew between browser and NAS clocks is not.
const FUTURE_SLACK_SECONDS = 300;

const int = (raw: string | undefined) => {
	const n = Number(raw);
	return Number.isInteger(n) ? n : null;
};

function parseNew(body: unknown, now: number): NewOperatorMarker | string {
	if (typeof body !== 'object' || body === null) return 'expected a JSON object';
	const b = body as Record<string, unknown>;
	if (typeof b.at !== 'number' || !Number.isInteger(b.at) || b.at <= 0) return 'at must be unix seconds';
	if (b.at > now + FUTURE_SLACK_SECONDS) return 'at is in the future';
	if (typeof b.label !== 'string' || b.label.trim() === '') return 'label is required';
	if (b.label.trim().length > MAX_LABEL) return `label is longer than ${MAX_LABEL} characters`;
	const s = b.scope as Record<string, unknown> | undefined;
	let scope: NewOperatorMarker['scope'];
	if (s?.type === 'system') scope = { type: 'system' };
	else if (s?.type === 'pool' && typeof s.pool === 'string' && s.pool !== '') scope = { type: 'pool', pool: s.pool };
	else if (s?.type === 'drive' && typeof s.disk_id === 'number') scope = { type: 'drive', disk_id: s.disk_id };
	else return 'scope must be system, a pool or a drive';
	return { at: b.at, label: b.label.trim(), scope };
}

// Change markers and the before/after around one (#428).
export function changesRoutes(db: Database) {
	const app = new Hono();

	app.get('/change-markers', c => {
		const from = int(c.req.query('from')) ?? 0;
		const to = int(c.req.query('to')) ?? Number.MAX_SAFE_INTEGER;
		return c.json(listMarkers(db, from, to));
	});

	app.post('/change-markers', async c => {
		const now = Math.floor(Date.now() / 1000);
		const parsed = parseNew(await c.req.json().catch(() => null), now);
		if (typeof parsed === 'string') return c.json({ error: parsed }, 400);
		const scope = operatorScope(db, parsed.scope);
		if (!scope) return c.json({ error: `unknown ${parsed.scope.type}` }, 400);
		const id = recordMarker(db, { at: parsed.at, kind: 'operator', source: 'operator', scope, label: parsed.label });
		return c.json(getMarker(db, id!), 201);
	});

	app.delete('/change-markers/:id', c => {
		const id = int(c.req.param('id'));
		if (id === null) return c.json({ error: 'bad id' }, 400);
		const result = deleteOperatorMarker(db, id);
		if (result === 'not_found') return c.json({ error: 'not found' }, 404);
		if (result === 'not_operator') return c.json({ error: 'only an operator marker can be deleted' }, 409);
		return c.body(null, 204);
	});

	app.get('/change-markers/:id/comparison', c => {
		const id = int(c.req.param('id'));
		if (id === null) return c.json({ error: 'bad id' }, 400);
		const days = Number(c.req.query('days'));
		const requestedSeconds = Number.isFinite(days) && days > 0 ? Math.round(days * DAY) : undefined;
		const comparison = compareAroundMarker(db, id, { requestedSeconds });
		return comparison ? c.json(comparison) : c.json({ error: 'not found' }, 404);
	});

	return app;
}
