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
import { getDatasetAttachments, type DatasetAttachment } from './datasetAttachments';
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

export type IdentityDetail = {
	identity: IdentityRow;
	audit: IdentityAuditEntry[];
	activity: IdentityActivity;
	// Configuration, not inference — the panel ranks it above the KB's generic
	// prose for that reason (#235).
	attachments: DatasetAttachment[];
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

// Session and wake totals for one identity. Two queries rather than one joined
// aggregate on purpose: joining io_sessions to wake_attributions through the
// identity multiplies the rows, and every count on both sides comes back wrong.
export function getIdentityActivity(db: Database, id: number): IdentityActivity {
	const s = db
		.prepare(
			`SELECT COUNT(*) AS sessions,
              COALESCE(SUM(read_count), 0)  AS reads,
              COALESCE(SUM(write_count), 0) AS writes,
              MIN(started_at) AS first_at,
              MAX(ended_at)   AS last_at
         FROM io_sessions WHERE identity_id = ?`,
		)
		.get(id) as Record<string, number | null>;

	const w = db
		.prepare(
			`SELECT COUNT(DISTINCT wake_event_id) AS wakes,
              MIN(first_event_at) AS first_at,
              MAX(last_event_at)  AS last_at
         FROM wake_attributions WHERE identity_id = ?`,
		)
		.get(id) as Record<string, number | null>;

	const pools = (
		db
			.prepare(
				`SELECT DISTINCT pool FROM (
           SELECT pool FROM io_sessions       WHERE identity_id = ?1
           UNION
           SELECT pool FROM wake_attributions WHERE identity_id = ?1
         ) WHERE pool IS NOT NULL AND pool <> '' ORDER BY pool`,
			)
			.all(id) as { pool: string }[]
	).map(r => r.pool);

	// An identity may have sessions, wakes, or both; take the outer bound of
	// whichever sides actually have rows.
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

export function getIdentityDatasets(db: Database, id: number): string[] {
	return (
		db
			.prepare(
				`SELECT DISTINCT dataset FROM (
           SELECT dataset FROM io_sessions       WHERE identity_id = ?1
           UNION
           SELECT dataset FROM wake_attributions WHERE identity_id = ?1
         ) WHERE dataset IS NOT NULL AND dataset <> '' ORDER BY dataset`,
			)
			.all(id) as { dataset: string }[]
	).map(r => r.dataset);
}

// Joined through the dataset, not the identity: attachments are a property of
// the path, so two identities on one share read the same fact.
export function getIdentityAttachments(db: Database, id: number): DatasetAttachment[] {
	return getDatasetAttachments(db, getIdentityDatasets(db, id));
}

// The whole panel payload for one identity, or null when the id is unknown.
export function getIdentityDetail(db: Database, id: number): IdentityDetail | null {
	const identity = db.prepare('SELECT * FROM attribution_identities WHERE id = ?').get(id) as IdentityRow | undefined;
	if (!identity) return null;
	return {
		identity,
		audit: getIdentityAudit(db, id),
		activity: getIdentityActivity(db, id),
		attachments: getIdentityAttachments(db, id),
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
};

// Newest first, bounded: a year-old daemon has tens of thousands.
export function getIdentityEvents(db: Database, id: number, limit: number): IdentityEvent[] {
	const rows = db
		.prepare(
			`SELECT s.id, s.pool, s.dataset, s.started_at, s.ended_at, s.open,
              s.active_seconds, s.read_count, s.write_count, ${WOKE_DISK_SQL}
         FROM io_sessions s
        WHERE s.identity_id = ?
        ORDER BY s.started_at DESC
        LIMIT ?`,
		)
		.all(id, limit) as Record<string, number | string | null>[];

	return rows.map(r => ({
		id: Number(r.id),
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

export type IdentityListRow = {
	id: number;
	process: string;
	raw_process: string;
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

// Every identity with getIdentityActivity's totals, so a row's numbers match its detail page.
// Each side aggregates before the join for the reason given above getIdentityActivity.
export function listIdentities(db: Database): IdentityListRow[] {
	const rows = db
		.prepare(
			`SELECT i.id, i.process, i.raw_process, i.known_cause, i.container_name,
              i.compose_project, i.compose_service, i.first_seen, i.last_seen,
              COALESCE(w.wakes, 0) AS wakes, COALESCE(s.sessions, 0) AS sessions,
              COALESCE(s.reads, 0) AS reads, COALESCE(s.writes, 0) AS writes
         FROM attribution_identities i
         LEFT JOIN (SELECT identity_id, COUNT(*) AS sessions,
                           SUM(read_count) AS reads, SUM(write_count) AS writes
                      FROM io_sessions WHERE identity_id IS NOT NULL GROUP BY identity_id) s
                ON s.identity_id = i.id
         LEFT JOIN (SELECT identity_id, COUNT(DISTINCT wake_event_id) AS wakes
                      FROM wake_attributions WHERE identity_id IS NOT NULL GROUP BY identity_id) w
                ON w.identity_id = i.id
        ORDER BY wakes DESC, i.last_seen DESC, i.id`,
		)
		.all() as Omit<IdentityListRow, 'pools'>[];

	const pools = new Map<number, string[]>();
	for (const r of db
		.prepare(
			`SELECT identity_id, pool FROM (
           SELECT identity_id, pool FROM io_sessions       WHERE identity_id IS NOT NULL
           UNION
           SELECT identity_id, pool FROM wake_attributions WHERE identity_id IS NOT NULL
         ) WHERE pool IS NOT NULL AND pool <> '' ORDER BY identity_id, pool`,
		)
		.all() as { identity_id: number; pool: string }[]) {
		const list = pools.get(r.identity_id);
		if (list) list.push(r.pool);
		else pools.set(r.identity_id, [r.pool]);
	}

	return rows.map(r => ({ ...r, pools: pools.get(r.id) ?? [] }));
}
