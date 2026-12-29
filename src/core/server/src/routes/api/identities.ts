import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import {
	getIdentityDetail,
	getIdentityEvents,
	getProcessGroupDetail,
	getProcessGroupEvents,
	listIdentities,
	listProcessGroups,
} from '../../db/queries/identities';
import { sessionPower } from '../../db/queries/sessionPower';
import { guidanceView, programById } from '../../poller/attribution/knowledge/registry';

const DEFAULT_EVENTS = 500;
const MAX_EVENTS = 2000;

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

	app.get('/identities', c =>
		c.json(
			listIdentities(db).map(({ known_cause, command_line: _command, user_id: _user, cgroup_path: _cgroup, ...r }) => {
				const program = known_cause ? programById(known_cause) : undefined;
				return { ...r, program: program ? { id: program.id, label: program.label } : null };
			}),
		),
	);

	app.get('/identities/:id', c => {
		const id = Number.parseInt(c.req.param('id'), 10);
		if (!Number.isFinite(id)) return c.json({ error: 'bad id' }, 400);

		const detail = getIdentityDetail(db, id);
		if (!detail) return c.json({ error: 'not found' }, 404);

		const sessionId = Number(c.req.query('session'));
		const power = Number.isSafeInteger(sessionId) && sessionId > 0 ? sessionPower(db, id, sessionId) : null;
		const program = detail.identity.known_cause ? programById(detail.identity.known_cause) : undefined;

		return c.json({
			identity: detail.identity,
			...(power && { session_power: { id: sessionId, state: power } }),
			program: program ? guidanceView(program) : null,
			// Set when the row carries a cause the registry no longer knows. The
			// panel says so rather than silently showing an unrecognised identity,
			// since the two states have very different causes.
			stale_cause: detail.identity.known_cause && !program ? detail.identity.known_cause : null,
			group_size: detail.groupSize,
			datasets: detail.datasets,
			audit: detail.audit,
			activity: detail.activity,
		});
	});

	// Capped rather than paged: the page draws the whole set at once.
	const limitOf = (raw: string | undefined): number => {
		const asked = Number.parseInt(raw ?? '', 10);
		return Number.isFinite(asked) ? Math.min(Math.max(asked, 1), MAX_EVENTS) : DEFAULT_EVENTS;
	};

	app.get('/identities/:id/events', c => {
		const id = Number.parseInt(c.req.param('id'), 10);
		if (!Number.isFinite(id)) return c.json({ error: 'bad id' }, 400);
		return c.json(getIdentityEvents(db, id, limitOf(c.req.query('limit'))));
	});

	// Every identity listed under one name (#573): what the Processes page shows by default.
	// `from`/`to` narrow it to what each process did in that window; without them, all history.
	app.get('/process-groups', c => {
		const { from, to } = c.req.query();
		const window = { from: Number(from ?? 0), to: Number(to ?? Number.MAX_SAFE_INTEGER) };
		if (!Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from >= window.to) {
			return c.json({ error: 'bad range' }, 400);
		}
		return c.json(
			listProcessGroups(db, from === undefined && to === undefined ? undefined : window).map(
				({ known_causes, ...g }) => ({
					...g,
					programs: known_causes.flatMap(id => {
						const p = programById(id);
						return p ? [{ id: p.id, label: p.label }] : [];
					}),
				}),
			),
		);
	});

	app.get('/process-groups/:name', c => {
		const detail = getProcessGroupDetail(db, c.req.param('name'));
		if (!detail) return c.json({ error: 'not found' }, 404);
		const causes = [...new Set(detail.members.flatMap(m => (m.known_cause ? [m.known_cause] : [])))];
		return c.json({
			name: detail.name,
			activity: detail.activity,
			programs: causes.flatMap(id => {
				const p = programById(id);
				return p ? [guidanceView(p)] : [];
			}),
			stale_causes: causes.filter(id => !programById(id)),
			members: detail.members.map(({ known_cause, ...m }) => {
				const p = known_cause ? programById(known_cause) : undefined;
				return { ...m, program: p ? { id: p.id, label: p.label } : null };
			}),
		});
	});

	app.get('/process-groups/:name/events', c =>
		c.json(getProcessGroupEvents(db, c.req.param('name'), limitOf(c.req.query('limit')))),
	);

	return app;
}
