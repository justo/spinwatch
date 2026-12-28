import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { wattEstimates } from '../../power/guess';
import { getKbDigest, dismissKbDigest } from '../../db/queries/knowledge';
import { guidanceView, programs, programById, signatureFingerprint } from '../../poller/attribution/knowledge/registry';
import { causeGuidance } from '../../poller/attribution/causes/guidance';
import { rematchIdentities } from '../../poller/attribution/knowledge/backfill';
import { dismissTierNotice, getTierNotice } from '../../db/tierRederive';

// Knowledge-base endpoints (#78).
//
// Program prose is served from code rather than read back from the database:
// rows store the program id only, so editing a label or advice string reaches
// every historical row on the next deploy with no migration and no re-match.
export function knowledgeRoutes(db: Database) {
	const app = new Hono();

	// What the knowledge base currently knows. Used by the UI to render labels
	// and advice for a stored known_cause.
	app.get('/knowledge/programs', c =>
		c.json({
			fingerprint: signatureFingerprint,
			programs: programs.map(guidanceView),
		}),
	);

	app.get('/knowledge/programs/:id', c => {
		const program = programById(c.req.param('id'));
		if (!program) return c.json({ error: 'unknown program' }, 404);
		return c.json(guidanceView(program));
	});

	// A non-file cause's guidance (#182), keyed as its wake attributions are. Null
	// rather than 404 for a cause with none, such as a journal daemon.
	app.get('/knowledge/guidance/:source/:name', c => {
		return c.json({ guidance: causeGuidance(c.req.param('source'), c.req.param('name')) });
	});

	// What changed since the user last looked. Renders nothing when `empty`.
	app.get('/knowledge/digest', c => c.json(getKbDigest(db)));

	app.post('/knowledge/digest/dismiss', c => {
		dismissKbDigest(db, Math.floor(Date.now() / 1000));
		return c.json({ ok: true });
	});

	// Power tiers a newer drive database reclassified in stored history (#512).
	app.get('/drive-database/tier-changes', c => c.json(getTierNotice(db)));

	app.post('/drive-database/tier-changes/dismiss', c => {
		dismissTierNotice(db);
		return c.json({ ok: true });
	});

	app.get('/drive-database/estimates', c => {
		const rows = db.prepare('SELECT DISTINCT model FROM disks').all() as { model: string | null }[];
		return c.json(wattEstimates(rows.map(r => r.model)));
	});

	// Manual re-match, for iterating on signatures without a redeploy. The boot
	// path is the normal trigger.
	app.post('/knowledge/rematch', c => {
		const result = rematchIdentities(db, { trigger: 'manual' });
		return c.json(result);
	});

	return app;
}
