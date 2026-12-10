// Identity detail read model (#171).
//
// One identity is "one distinct thing that touches a pool" — see db/identities.ts
// for why the facts are normalised into their own table. This module answers the
// question the detail panel asks about one of them: what did we capture, what did
// we decide it was, why, and what has it actually been doing.
//
// Everything here is *stored* fact. The knowledge-base prose (label, category,
// advice) is deliberately absent: it is resolved from code by the route, so
// rewording a program reaches every historical row on the next deploy with no
// migration and no re-match. This layer must not cache it.

import type { Database } from 'bun:sqlite';
import type { IdentityRow } from '../identities';
import { WOKE_DISK_SQL } from './timeline';

// One recorded change of verdict for this identity, newest first. Only
// transitions are stored (see migration 18), so an identity whose label has
// never moved returns an empty trail — which is the common, healthy case.
export type IdentityAuditEntry = {
	at: number;
	kb_fingerprint: string;
	old_cause: string | null;
	new_cause: string | null;
	matched_signature: string | null;
	// Programs that also matched, as [{id, specificity}], when more than one did.
	// Parsed here rather than handed to the client as a JSON string.
	candidates: { id: string; specificity: number }[];
	rows_affected: number;
	trigger: string | null;
};

// What this identity has actually done, over all retained history. Deliberately
// unbounded by the caller's timeline window: the panel opens from three places
// with three different windows, and "12 sessions in the last 24h" invites the
// reader to conclude that is all there has ever been.
export type IdentityActivity = {
	sessions: number;
	wakes: number;
	reads: number;
	writes: number;
	// Distinct pools this identity has touched, for the panel's header line.
	pools: string[];
	firstActivityAt: number | null;
	lastActivityAt: number | null;
};

export type CaptureBackend = 'file_events' | 'ebpf';

const EBPF_SOURCES = "('disk_read', 'txg_writer')";

function capturedBy(fileEvents: unknown, ebpf: unknown): CaptureBackend[] {
	return [...(fileEvents ? ['file_events' as const] : []), ...(ebpf ? ['ebpf' as const] : [])];
}

export type IdentityDetail = {
	identity: IdentityRow;
	// From retained evidence; empty once it has all been pruned.
	captured_by: CaptureBackend[];
	// How many identities share this one's name, itself included (#573).
	groupSize: number;
	audit: IdentityAuditEntry[];
	activity: IdentityActivity;
	// Configuration, not inference — the panel ranks it above the KB's generic
	// prose for that reason (#235).
};

function parseCandidates(raw: unknown): { id: string; specificity: number }[] {
	if (typeof raw !== 'string' || raw === '') return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		// A malformed audit row must not take the whole panel down with it.
		return [];
	}
}

// The re-match trail for one identity. `trigger` is joined from the run so the
// panel can say whether a verdict moved on a deploy or from a manual re-match;
// it is null for rows written outside a run.
export function getIdentityAudit(db: Database, id: number): IdentityAuditEntry[] {
	const rows = db
		.prepare(
			`SELECT a.at, a.kb_fingerprint, a.old_cause, a.new_cause,
              a.matched_signature, a.candidates, a.rows_affected, r.trigger
         FROM attribution_audit a
         LEFT JOIN kb_backfill_runs r ON r.id = a.run_id
        WHERE a.identity_id = ?
        ORDER BY a.at DESC, a.id DESC`,
		)
		.all(id) as Record<string, unknown>[];

	return rows.map(r => ({
		at: Number(r.at),
		kb_fingerprint: String(r.kb_fingerprint),
		old_cause: (r.old_cause as string | null) ?? null,
		new_cause: (r.new_cause as string | null) ?? null,
		matched_signature: (r.matched_signature as string | null) ?? null,
		candidates: parseCandidates(r.candidates),
		rows_affected: Number(r.rows_affected),
		trigger: (r.trigger as string | null) ?? null,
	}));
}

// The name an identity is listed under (#573): the KB's display name, or the comm when nothing set one.
const IDENTITY_NAME_SQL = "COALESCE(NULLIF(process, ''), raw_process)";
const I_NAME_SQL = "COALESCE(NULLIF(i.process, ''), i.raw_process)";

// Which identities a read covers: one row, or every row listed under one name.
type Scope = { where: string; arg: number | string };
const oneIdentity = (id: number): Scope => ({ where: 'identity_id = ?1', arg: id });
const namedGroup = (name: string): Scope => ({
	where: `identity_id IN (SELECT id FROM attribution_identities WHERE ${IDENTITY_NAME_SQL} = ?1)`,
	arg: name,
});

// Two queries rather than one joined aggregate on purpose: joining io_sessions to
// wake_attributions through the identity multiplies the rows, and every count comes back wrong.
// Wakes are distinct wake events, so two members attributed to one wake count it once.
function activityOf(db: Database, scope: Scope): IdentityActivity {
	const s = db
		.prepare(
			`SELECT COUNT(*) AS sessions,
              COALESCE(SUM(read_count), 0)  AS reads,
              COALESCE(SUM(write_count), 0) AS writes,
              MIN(started_at) AS first_at,
              MAX(ended_at)   AS last_at
         FROM io_sessions WHERE ${scope.where} AND capture_kind <> 'ebpf_io'`,
		)
		.get(scope.arg) as Record<string, number | null>;

	const w = db
		.prepare(
			`SELECT COUNT(DISTINCT wake_event_id) AS wakes,
              MIN(first_event_at) AS first_at,
              MAX(last_event_at)  AS last_at
         FROM wake_attributions WHERE ${scope.where}`,
		)
		.get(scope.arg) as Record<string, number | null>;

	const pools = (
		db
			.prepare(
				`SELECT DISTINCT pool FROM (
           SELECT pool FROM io_sessions       WHERE ${scope.where} AND capture_kind <> 'ebpf_io'
           UNION
           SELECT pool FROM wake_attributions WHERE ${scope.where}
         ) WHERE pool IS NOT NULL AND pool <> '' ORDER BY pool`,
			)
			.all(scope.arg) as { pool: string }[]
	).map(r => r.pool);

	// Sessions, wakes, or both: take the outer bound of whichever sides have rows.
	const bounds = (a: number | null, b: number | null, pick: (x: number, y: number) => number): number | null =>
		a === null ? b : b === null ? a : pick(a, b);

	return {
		sessions: Number(s.sessions ?? 0),
		wakes: Number(w.wakes ?? 0),
		reads: Number(s.reads ?? 0),
		writes: Number(s.writes ?? 0),
		pools,
		firstActivityAt: bounds(s.first_at ?? null, w.first_at ?? null, Math.min),
		lastActivityAt: bounds(s.last_at ?? null, w.last_at ?? null, Math.max),
	};
}

export function getIdentityActivity(db: Database, id: number): IdentityActivity {
	return activityOf(db, oneIdentity(id));
}

// The whole panel payload for one identity, or null when the id is unknown.
export function getIdentityDetail(db: Database, id: number): IdentityDetail | null {
	const identity = db.prepare('SELECT * FROM attribution_identities WHERE id = ?').get(id) as IdentityRow | undefined;
	if (!identity) return null;
	const { n } = db
		.prepare(
			`SELECT COUNT(*) AS n FROM attribution_identities
        WHERE ${IDENTITY_NAME_SQL} = (SELECT ${IDENTITY_NAME_SQL} FROM attribution_identities WHERE id = ?)`,
		)
		.get(id) as { n: number };
	const c = db
		.prepare(
			`SELECT EXISTS(SELECT 1 FROM io_sessions WHERE identity_id = ?1 AND capture_kind = 'fanotify')
              OR EXISTS(SELECT 1 FROM wake_attributions WHERE identity_id = ?1 AND source = 'file') AS file_events,
              EXISTS(SELECT 1 FROM io_sessions WHERE identity_id = ?1 AND capture_kind <> 'fanotify')
              OR EXISTS(SELECT 1 FROM wake_attributions WHERE identity_id = ?1 AND source IN ${EBPF_SOURCES}) AS ebpf`,
		)
		.get(id) as { file_events: number; ebpf: number };
	return {
		identity,
		captured_by: capturedBy(c.file_events, c.ebpf),
		groupSize: n,
		audit: getIdentityAudit(db, id),
		activity: getIdentityActivity(db, id),
	};
}

// One continuous run of IO. `endedAt` is null while it is still going.
export type IdentityEvent = {
	id: number;
	pool: string;
	dataset: string | null;
	startedAt: number;
	endedAt: number | null;
	activeSeconds: number;
	readCount: number;
	writeCount: number;
	wokeDisk: boolean;
	identityId: number;
};

// Newest first, bounded: a year-old daemon has tens of thousands.
function eventsOf(db: Database, scope: Scope, limit: number): IdentityEvent[] {
	const rows = db
		.prepare(
			`SELECT s.id, s.identity_id, s.pool, s.dataset, s.started_at, s.ended_at, s.open,
              s.active_seconds, s.read_count, s.write_count, ${WOKE_DISK_SQL}
         FROM io_sessions s
        WHERE s.${scope.where} AND s.capture_kind <> 'ebpf_io'
        ORDER BY s.started_at DESC
        LIMIT ?2`,
		)
		.all(scope.arg, limit) as Record<string, number | string | null>[];

	return rows.map(r => ({
		id: Number(r.id),
		identityId: Number(r.identity_id),
		pool: String(r.pool ?? ''),
		dataset: (r.dataset as string | null) || null,
		startedAt: Number(r.started_at),
		endedAt: r.open === 1 ? null : Number(r.ended_at),
		activeSeconds: Number(r.active_seconds ?? 0),
		readCount: Number(r.read_count ?? 0),
		writeCount: Number(r.write_count ?? 0),
		wokeDisk: r.woke_disk === 1,
	}));
}

export function getIdentityEvents(db: Database, id: number, limit: number): IdentityEvent[] {
	return eventsOf(db, oneIdentity(id), limit);
}

export function getProcessGroupEvents(db: Database, name: string, limit: number): IdentityEvent[] {
	return eventsOf(db, namedGroup(name), limit);
}

export type IdentityListRow = {
	id: number;
	process: string;
	raw_process: string;
	command_line: string;
	user_id: number | null;
	cgroup_path: string;
	known_cause: string | null;
	container_name: string;
	compose_project: string;
	compose_service: string;
	first_seen: number;
	last_seen: number;
	wakes: number;
	sessions: number;
	reads: number;
	writes: number;
	pools: string[];
	captured_by: CaptureBackend[];
};

// Every identity with getIdentityActivity's totals, so a row's numbers match its detail page.
// Each side aggregates before the join for the reason given above getIdentityActivity.
export function listIdentities(db: Database, name?: string): IdentityListRow[] {
	const historyFilter = name === undefined ? 'identity_id IS NOT NULL' : namedGroup(name).where;
	const identityFilter = name === undefined ? '' : `WHERE ${I_NAME_SQL} = ?1`;
	const params = name === undefined ? [] : [name];
	const rows = db
		.prepare(
			`SELECT i.id, i.process, i.raw_process, i.command_line, i.user_id, i.cgroup_path,
              i.known_cause, i.container_name,
              i.compose_project, i.compose_service, i.first_seen, i.last_seen,
              COALESCE(w.wakes, 0) AS wakes, COALESCE(s.sessions, 0) AS sessions,
              COALESCE(s.reads, 0) AS reads, COALESCE(s.writes, 0) AS writes,
              COALESCE(k.file_events, 0) OR COALESCE(w.file_events, 0) AS file_events,
              COALESCE(k.ebpf, 0) OR COALESCE(w.ebpf, 0) AS ebpf
         FROM attribution_identities i
         LEFT JOIN (SELECT identity_id, COUNT(*) AS sessions,
                           SUM(read_count) AS reads, SUM(write_count) AS writes
                      FROM io_sessions WHERE ${historyFilter} AND capture_kind <> 'ebpf_io' GROUP BY identity_id) s
                ON s.identity_id = i.id
         LEFT JOIN (SELECT identity_id, MAX(capture_kind = 'fanotify') AS file_events,
                           MAX(capture_kind <> 'fanotify') AS ebpf
                      FROM io_sessions WHERE ${historyFilter} GROUP BY identity_id) k
                ON k.identity_id = i.id
         LEFT JOIN (SELECT identity_id, COUNT(DISTINCT wake_event_id) AS wakes,
                           MAX(source = 'file') AS file_events, MAX(source IN ${EBPF_SOURCES}) AS ebpf
                      FROM wake_attributions WHERE ${historyFilter} GROUP BY identity_id) w
                ON w.identity_id = i.id
        ${identityFilter}
        ORDER BY wakes DESC, i.last_seen DESC, i.id`,
		)
		.all(...params) as (Omit<IdentityListRow, 'pools' | 'captured_by'> & { file_events: number; ebpf: number })[];

	const pools = new Map<number, string[]>();
	for (const r of db
		.prepare(
			`SELECT identity_id, pool FROM (
           SELECT identity_id, pool FROM io_sessions       WHERE ${historyFilter} AND capture_kind <> 'ebpf_io'
           UNION
           SELECT identity_id, pool FROM wake_attributions WHERE ${historyFilter}
         ) WHERE pool IS NOT NULL AND pool <> '' ORDER BY identity_id, pool`,
		)
		.all(...params) as { identity_id: number; pool: string }[]) {
		const list = pools.get(r.identity_id);
		if (list) list.push(r.pool);
		else pools.set(r.identity_id, [r.pool]);
	}

	return rows.map(({ file_events, ebpf, ...r }) => ({
		...r,
		pools: pools.get(r.id) ?? [],
		captured_by: capturedBy(file_events, ebpf),
	}));
}

export type ProcessApp = { container_name: string; compose_project: string; compose_service: string };

// One row of the Processes list (#573): every identity listed under one name.
export type ProcessGroupRow = {
	name: string;
	members: number;
	raw_processes: string[];
	known_causes: string[];
	apps: ProcessApp[];
	first_seen: number;
	last_seen: number;
	wakes: number;
	sessions: number;
	reads: number;
	writes: number;
	pools: string[];
};

export function listProcessGroups(db: Database): ProcessGroupRow[] {
	const wakes = new Map(
		(
			db
				.prepare(
					`SELECT ${I_NAME_SQL} AS name,
                  COUNT(DISTINCT wa.wake_event_id) AS wakes
             FROM wake_attributions wa
             JOIN attribution_identities i ON i.id = wa.identity_id
            GROUP BY name`,
				)
				.all() as { name: string; wakes: number }[]
		).map(r => [r.name, r.wakes]),
	);

	const groups = new Map<string, ProcessGroupRow>();
	for (const r of listIdentities(db)) {
		const name = r.process || r.raw_process;
		let g = groups.get(name);
		if (!g) {
			g = {
				name,
				members: 0,
				raw_processes: [],
				known_causes: [],
				apps: [],
				first_seen: r.first_seen,
				last_seen: r.last_seen,
				wakes: wakes.get(name) ?? 0,
				sessions: 0,
				reads: 0,
				writes: 0,
				pools: [],
			};
			groups.set(name, g);
		}
		g.members++;
		g.sessions += r.sessions;
		g.reads += r.reads;
		g.writes += r.writes;
		g.first_seen = Math.min(g.first_seen, r.first_seen);
		g.last_seen = Math.max(g.last_seen, r.last_seen);
		addUnique(g.raw_processes, r.raw_process);
		if (r.known_cause) addUnique(g.known_causes, r.known_cause);
		for (const p of r.pools) addUnique(g.pools, p);
		if (
			(r.container_name || r.compose_project) &&
			!g.apps.some(
				a =>
					a.container_name === r.container_name &&
					a.compose_project === r.compose_project &&
					a.compose_service === r.compose_service,
			)
		)
			g.apps.push({
				container_name: r.container_name,
				compose_project: r.compose_project,
				compose_service: r.compose_service,
			});
	}
	for (const g of groups.values()) g.pools.sort();
	return [...groups.values()].sort((a, b) => b.wakes - a.wakes || b.last_seen - a.last_seen);
}

function addUnique(list: string[], v: string): void {
	if (!list.includes(v)) list.push(v);
}

export type ProcessGroupDetail = {
	name: string;
	members: IdentityListRow[];
	activity: IdentityActivity;
};

export function getProcessGroupDetail(db: Database, name: string): ProcessGroupDetail | null {
	const members = listIdentities(db, name);
	if (members.length === 0) return null;
	const scope = namedGroup(name);
	return {
		name,
		members,
		activity: activityOf(db, scope),
	};
}
