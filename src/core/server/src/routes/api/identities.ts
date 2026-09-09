import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { getIdentityDetail, getIdentityInstances } from '../../db/queries/identities';
import { programById } from '../../poller/attribution/knowledge/registry';

const DEFAULT_INSTANCES = 500;
const MAX_INSTANCES = 2000;

// Identity detail (#171) — everything the detail panel renders about one
// attribution identity.
//
// The knowledge-base half is resolved from code on every request, exactly as
// /knowledge/programs does: the row stores a program id and nothing else, so
// editing a label or an advice paragraph reaches every historical identity on
// the next deploy with no migration and no re-match. `program` is null both when
// nothing matched and when a stored id no longer exists in the registry — a
// program that was removed or renamed — and the panel renders the raw facts
// either way, which is precisely the case where the user needs them most.
export function identitiesRoutes(db: Database) {
	const app = new Hono();

	app.get('/identities/:id', c => {
		const id = Number.parseInt(c.req.param('id'), 10);
		if (!Number.isFinite(id)) return c.json({ error: 'bad id' }, 400);

		const detail = getIdentityDetail(db, id);
		if (!detail) return c.json({ error: 'not found' }, 404);

		const program = detail.identity.known_cause ? programById(detail.identity.known_cause) : undefined;

		return c.json({
			identity: detail.identity,
			program: program
				? {
						id: program.id,
						label: program.label,
						category: program.category,
						expected: program.expected,
						advice: program.advice,
						docs_url: program.docsUrl ?? null,
						sources: program.sources ?? [],
					}
				: null,
			// Set when the row carries a cause the registry no longer knows. The
			// panel says so rather than silently showing an unrecognised identity,
			// since the two states have very different causes.
			stale_cause: detail.identity.known_cause && !program ? detail.identity.known_cause : null,
			audit: detail.audit,
			activity: detail.activity,
			// Stored, unlike `program` above: a rename is a real change to what
			// uses the dataset, not a rewording (#235).
			attachments: detail.attachments,
		});
	});

	// The instances behind the totals (#171 follow-up), for the process page's
	// strip and list. Capped rather than paged: the page draws the whole set at
	// once, so more rows than fit in a strip would be bytes nobody looks at.
	app.get('/identities/:id/instances', c => {
		const id = Number.parseInt(c.req.param('id'), 10);
		if (!Number.isFinite(id)) return c.json({ error: 'bad id' }, 400);
		const asked = Number.parseInt(c.req.query('limit') ?? '', 10);
		const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), MAX_INSTANCES) : DEFAULT_INSTANCES;
		return c.json(getIdentityInstances(db, id, limit));
	});

	return app;
}
