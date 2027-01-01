import { Hono, type Context } from 'hono';
import type { Database } from 'bun:sqlite';
import { systemChangesEnabled } from '@spinwatch/shared';
import { getConfig } from '../../db';
import {
	deleteRemedyWriteKey,
	getRemedyWriteKeyInfo,
	normaliseRemedyWriteKey,
	RemedyWriteKeyError,
} from '../../db/queries/remedyWriteKey';
import { getAdminAccount } from '../../db/queries/adminAccount';
import { log } from '../../log';
import {
	applyManaged,
	findRemedy,
	previewManaged,
	refused,
	type RemedyProbe,
	undoManaged,
	saveValidatedWriteKey,
} from '../../remedyActions/actions';
import { remedyInputs } from '../../remedies/context';
import { buildSystemChanges } from '../../remedies/view';

// Patches (#426). GET is read-only; every write needs the confirm header,
// which no cross-origin request can set without a preflight (the maintenance
// routes' CSRF control), naming the operation.
const CONFIRM_HEADER = 'x-spinwatch-confirm';

const confirmed = (c: Context, op: string) => c.req.header(CONFIRM_HEADER) === op;

export function remedyRoutes(db: Database, pollIntervalSeconds?: () => number, probe?: RemedyProbe | null) {
	const app = new Hono();
	const now = () => Math.floor(Date.now() / 1000);
	const enabled = () => systemChangesEnabled(getConfig(db));

	app.get('/remedies', c => c.json(buildSystemChanges(remedyInputs(db, now(), pollIntervalSeconds?.()))));

	app.get('/remedies/write-key', c => c.json(getRemedyWriteKeyInfo(db)));

	app.put('/remedies/write-key', async c => {
		if (!confirmed(c, 'remedy-write-key')) return c.json({ error: 'missing confirmation header' }, 400);
		if (!enabled()) return c.json({ error: 'Patches are switched off' }, 409);
		if (!probe) return c.json({ error: 'no probe configured' }, 503);
		let key: { username: string; apiKey: string };
		try {
			key = normaliseRemedyWriteKey((await c.req.json<Record<string, unknown> | null>().catch(() => null)) ?? {});
		} catch (e) {
			if (e instanceof RemedyWriteKeyError) return c.json({ error: e.message }, 400);
			throw e;
		}
		const verdict = await saveValidatedWriteKey(db, probe, key, now());
		if (!verdict.ok) return c.json({ error: verdict.message, code: verdict.code }, 400);
		log.info('remedy write key saved', { actor: getAdminAccount(db)?.username ?? null, username: key.username });
		return c.json(getRemedyWriteKeyInfo(db));
	});

	// Works with Patches off too: removing a root-equivalent key is never blocked.
	app.delete('/remedies/write-key', c => {
		if (!confirmed(c, 'remedy-write-key')) return c.json({ error: 'missing confirmation header' }, 400);
		const removed = deleteRemedyWriteKey(db);
		if (removed) log.info('remedy write key deleted', { actor: getAdminAccount(db)?.username ?? null });
		return c.json(getRemedyWriteKeyInfo(db));
	});

	app.get('/remedies/:id/preview', c => {
		const r = findRemedy(c.req.param('id'));
		const preview = r && previewManaged(r);
		if (!preview) return c.json({ error: 'no managed plan for this remedy' }, 404);
		return c.json(preview);
	});

	app.post('/remedies/:id/apply', async c => {
		if (!confirmed(c, 'remedy-apply')) return c.json({ error: 'missing confirmation header' }, 400);
		const r = findRemedy(c.req.param('id'));
		if (!r) return c.json({ error: 'unknown remedy' }, 404);
		if (!enabled()) return c.json(refused('unavailable', 'Patches are switched off.'), 409);
		if (!probe) return c.json(refused('unavailable', 'No probe is configured.'), 503);
		const body = await c.req.json<{ fingerprint?: unknown; confirm?: unknown } | null>().catch(() => null);
		if (body?.confirm !== 'apply' || typeof body.fingerprint !== 'string') {
			return c.json(refused('invalid', 'The apply was not confirmed.'), 400);
		}
		return c.json(await applyManaged(db, probe, r, body.fingerprint, now()));
	});

	// Undo is never blocked by the kill switch: switching the section off must not
	// strand entries SpinWatch created.
	app.post('/remedies/:id/undo', async c => {
		if (!confirmed(c, 'remedy-undo')) return c.json({ error: 'missing confirmation header' }, 400);
		const r = findRemedy(c.req.param('id'));
		if (!r) return c.json({ error: 'unknown remedy' }, 404);
		if (!probe) return c.json(refused('unavailable', 'No probe is configured.'), 503);
		const body = await c.req.json<{ confirm?: unknown } | null>().catch(() => null);
		// 'undo' is what a tab loaded before the rename still sends.
		if (body?.confirm !== 'remove' && body?.confirm !== 'undo')
			return c.json(refused('invalid', 'The removal was not confirmed.'), 400);
		return c.json(await undoManaged(db, probe, r, now()));
	});

	return app;
}
