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
import { HOUR } from '../../ioRollup/rollup';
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

export const MAX_IDENTITY_DATASETS = 10;

export type IdentityDetail = {
	identity: IdentityRow;
	// Most recent first, at most MAX_IDENTITY_DATASETS; empty once the evidence is pruned.
	datasets: string[];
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

// IO and wakes are read apart: joining them through the identity multiplies the rows and every count.
// Only the primary cause is credited with a wake; co-writers still count toward pools and bounds.
function activityOf(db: Database, scope: Scope): IdentityActivity {
	const io = db
		.prepare(
			`SELECT COALESCE(SUM(sessions), 0) AS sessions,
              ROUND(COALESCE(SUM(read_count), 0))  AS reads,
              ROUND(COALESCE(SUM(write_count), 0)) AS writes,
              MIN(hour_start) AS first_hour, MAX(last_at) AS last_at
         FROM io_rollup_hourly WHERE ${scope.where}`,
		)
		.get(scope.arg) as {
		sessions: number;
		reads: number;
		writes: number;
		first_hour: number | null;
		last_at: number | null;
	};

	const s = db
		.prepare(
			`SELECT MIN(started_at) AS first_at, MAX(ended_at) AS last_at
         FROM io_sessions WHERE ${scope.where} AND capture_kind <> 'ebpf_io'`,
		)
		.get(scope.arg) as Record<string, number | null>;

	const w = db
		.prepare(
			`SELECT COUNT(DISTINCT CASE WHEN is_primary = 1 THEN wake_event_id END) AS wakes,
              MIN(first_event_at) AS first_at,
              MAX(last_event_at)  AS last_at
         FROM wake_attributions WHERE ${scope.where}`,
		)
		.get(scope.arg) as Record<string, number | null>;

	const pools = (
		db
			.prepare(
				`SELECT DISTINCT pool FROM (
           SELECT pool FROM io_rollup_hourly  WHERE ${scope.where}
           UNION
           SELECT pool FROM wake_attributions WHERE ${scope.where}
         ) WHERE pool IS NOT NULL AND pool <> '' ORDER BY pool`,
			)
			.all(scope.arg) as { pool: string }[]
	).map(r => r.pool);

	const outer = (pick: (...times: number[]) => number, ...times: (number | null | undefined)[]): number | null => {
		const known = times.filter(t => t != null);
		return known.length > 0 ? pick(...known) : null;
	};
	// The rollup outlives sessions but only knows the hour, so an exact time inside that hour wins.
	const exact = outer(Math.min, s.first_at, w.first_at);
	const firstActivityAt =
		exact !== null && io.first_hour !== null && exact < io.first_hour + HOUR
			? exact
			: outer(Math.min, io.first_hour, exact);

	return {
		sessions: io.sessions,
		wakes: Number(w.wakes ?? 0),
		reads: io.reads,
		writes: io.writes,
		pools,
		firstActivityAt,
		lastActivityAt: outer(Math.max, io.last_at, s.last_at, w.last_at),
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
	return {
		identity,
		datasets: datasetsOf(db, id),
		groupSize: n,
		audit: getIdentityAudit(db, id),
		activity: getIdentityActivity(db, id),
	};
}

// Physical runs never carry a dataset, and no index finds them by identity.
function datasetsOf(db: Database, id: number): string[] {
	return (
		db
			.prepare(
				`SELECT dataset FROM (
           SELECT dataset, MAX(ended_at) AS at FROM io_sessions
            WHERE identity_id = ?1 AND capture_kind <> 'ebpf_io' AND dataset <> '' GROUP BY dataset
           UNION ALL
           SELECT d.dataset, MAX(d.last_at) AS at FROM io_sessions s
            JOIN io_session_datasets d ON d.session_id = s.id
            WHERE s.identity_id = ?1 AND s.capture_kind <> 'ebpf_io' GROUP BY d.dataset
           UNION ALL
           SELECT dataset, MAX(last_event_at) AS at FROM wake_attributions
            WHERE identity_id = ?1 AND dataset <> '' GROUP BY dataset
         ) GROUP BY dataset ORDER BY MAX(at) DESC, dataset LIMIT ?2`,
			)
			.all(id, MAX_IDENTITY_DATASETS) as { dataset: string }[]
	).map(r => r.dataset);
}

// An open session can collect more I/O after its last observation.
export type IdentityEvent = {
	id: number;
	pool: string;
	dataset: string | null;
	startedAt: number;
	endedAt: number | null;
	lastActivityAt?: number;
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
        ORDER BY s.started_at DESC, s.identity_id, s.id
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
		...(r.open === 1 && { lastActivityAt: Number(r.ended_at) }),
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
};

// Unix seconds, `to` exclusive.
export type HistoryWindow = { from: number; to: number };
const ALL_HISTORY: HistoryWindow = { from: 0, to: Number.MAX_SAFE_INTEGER };

// Each identity's IO per pool. An hour the window cuts gives a proportional share and events count
// in the hour they began, as ioRollup/load.ts does, so a range reads the same on Power.
function rollupTotals(db: Database, where: string, name: string | null, { from, to }: HistoryWindow) {
	const read = (columns: string, group: string) =>
		`SELECT identity_id, pool, ${columns} FROM io_rollup_hourly
      WHERE ${where} AND hour_start > ?2 - 3600 AND hour_start < ?3 AND last_at >= ?2 AND ${group}`;
	const whole = 'hour_start >= ?2 AND hour_start + 3600 <= ?3';
	const share = '((MIN(hour_start + span, ?3) - MAX(hour_start, ?2)) * 1.0 / span)';
	return db
		.prepare(
			`${read('SUM(sessions) AS sessions, SUM(read_count) AS reads, SUM(write_count) AS writes', whole)}
        GROUP BY identity_id, pool
       UNION ALL
       SELECT identity_id, pool, CASE WHEN hour_start >= ?2 THEN sessions ELSE 0 END,
              read_count * ${share}, write_count * ${share}
         FROM (${read(
						`hour_start, sessions, read_count, write_count, MAX(1, MIN(3600, unixepoch() - hour_start)) AS span`,
						`NOT (${whole})`,
					)})
        WHERE hour_start + span > ?2`,
		)
		.all(name, from, to) as { identity_id: number; pool: string; sessions: number; reads: number; writes: number }[];
}

// Every identity with getIdentityActivity's totals, so a row's numbers match its detail page.
// A window keeps only the identities active in it.
export function listIdentities(db: Database, opts: { name?: string; window?: HistoryWindow } = {}): IdentityListRow[] {
	const { name, window = ALL_HISTORY } = opts;
	const scope = name === undefined ? null : namedGroup(name);
	const historyFilter = scope?.where ?? 'identity_id IS NOT NULL';
	const identities = db
		.prepare(
			`SELECT i.id, i.process, i.raw_process, i.command_line, i.user_id, i.cgroup_path,
              i.known_cause, i.container_name,
              i.compose_project, i.compose_service, i.first_seen, i.last_seen
         FROM attribution_identities i ${scope ? `WHERE ${I_NAME_SQL} = ?1` : ''}`,
		)
		.all(...(scope ? [scope.arg] : [])) as Omit<IdentityListRow, 'wakes' | 'sessions' | 'reads' | 'writes' | 'pools'>[];

	const totals = new Map<number, Pick<IdentityListRow, 'wakes' | 'sessions' | 'reads' | 'writes' | 'pools'>>();
	const totalOf = (id: number) => {
		let t = totals.get(id);
		if (!t) totals.set(id, (t = { wakes: 0, sessions: 0, reads: 0, writes: 0, pools: [] }));
		return t;
	};
	for (const r of rollupTotals(db, historyFilter, name ?? null, window)) {
		const t = totalOf(r.identity_id);
		t.sessions += r.sessions;
		t.reads += r.reads;
		t.writes += r.writes;
		if (r.pool) addUnique(t.pools, r.pool);
	}
	for (const r of db
		.prepare(
			`SELECT wa.identity_id, wa.pool, COUNT(DISTINCT CASE WHEN wa.is_primary = 1 THEN wa.wake_event_id END) AS wakes
         FROM wake_attributions wa JOIN wake_events we ON we.id = wa.wake_event_id
        WHERE wa.${historyFilter} AND we.woken_at >= ?2 AND we.woken_at < ?3
        GROUP BY wa.identity_id, wa.pool`,
		)
		.all(name ?? null, window.from, window.to) as { identity_id: number; pool: string | null; wakes: number }[]) {
		const t = totalOf(r.identity_id);
		t.wakes += r.wakes;
		if (r.pool) addUnique(t.pools, r.pool);
	}

	return identities
		.filter(i => !opts.window || totals.has(i.id))
		.map(i => {
			const t = totalOf(i.id);
			return { ...i, ...t, reads: Math.round(t.reads), writes: Math.round(t.writes), pools: t.pools.sort() };
		})
		.sort((a, b) => b.wakes - a.wakes || b.last_seen - a.last_seen || a.id - b.id);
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

export function listProcessGroups(db: Database, window?: HistoryWindow): ProcessGroupRow[] {
	const { from, to } = window ?? ALL_HISTORY;
	const wakes = new Map(
		(
			db
				.prepare(
					`SELECT ${I_NAME_SQL} AS name,
                  COUNT(DISTINCT CASE WHEN wa.is_primary = 1 THEN wa.wake_event_id END) AS wakes
             FROM wake_attributions wa
             JOIN attribution_identities i ON i.id = wa.identity_id
             JOIN wake_events we ON we.id = wa.wake_event_id
            WHERE we.woken_at >= ?1 AND we.woken_at < ?2
            GROUP BY name`,
				)
				.all(from, to) as { name: string; wakes: number }[]
		).map(r => [r.name, r.wakes]),
	);

	const groups = new Map<string, ProcessGroupRow>();
	for (const r of listIdentities(db, { window })) {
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
	const members = listIdentities(db, { name });
	if (members.length === 0) return null;
	const scope = namedGroup(name);
	return {
		name,
		members,
		activity: activityOf(db, scope),
	};
}
