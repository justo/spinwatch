import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getKbDigest, dismissKbDigest } from '../../db/queries/knowledge';
import { programs, programById, signatureFingerprint } from '../../poller/attribution/knowledge/registry';
import { rematchIdentities } from '../../poller/attribution/knowledge/backfill';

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
			programs: programs.map(p => ({
				id: p.id,
				label: p.label,
				category: p.category,
				expected: p.expected,
				advice: p.advice,
				docs_url: p.docsUrl ?? null,
			})),
		}),
	);

	app.get('/knowledge/programs/:id', c => {
		const program = programById(c.req.param('id'));
		if (!program) return c.json({ error: 'unknown program' }, 404);
		return c.json({
			id: program.id,
			label: program.label,
			category: program.category,
			expected: program.expected,
			advice: program.advice,
			docs_url: program.docsUrl ?? null,
		});
	});

	// What changed since the user last looked. Renders nothing when `empty`.
	app.get('/knowledge/digest', c => c.json(getKbDigest(db)));

	app.post('/knowledge/digest/dismiss', c => {
		dismissKbDigest(db, Math.floor(Date.now() / 1000));
		return c.json({ ok: true });
	});

	// Manual re-match, for iterating on signatures without a redeploy. The boot
	// path is the normal trigger.
	app.post('/knowledge/rematch', c => {
		const result = rematchIdentities(db, { trigger: 'manual' });
		return c.json(result);
	});

	return app;
}
