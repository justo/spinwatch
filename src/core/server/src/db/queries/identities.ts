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

// One recorded change of verdict for this identity, newest first. Only
// transitions are stored (see migration 18), so an identity whose label has
// never moved returns an empty trail — which is the common, healthy case.
export type IdentityAuditEntry = {
	at: number;
	kb_fingerprint: string;
	old_cause: string | null;
	new_cause: string | null;
	matched_signature: number | null;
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
	// What TrueNAS says uses the datasets this identity has touched (#235).
	// Configuration, not inference — the panel ranks it above the knowledge
	// base's generic prose for that reason.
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
		matched_signature: r.matched_signature === null ? null : Number(r.matched_signature),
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

// The datasets this identity has touched, from both the wake and session sides.
// Blank and null are the same thing here: an attribution with no resolved
// dataset matches nothing in dataset_attachments anyway.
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

// What is configured against the datasets this identity touches. The join is
// through the dataset rather than through the identity on purpose: attachments
// are a property of the path, so two identities touching one share is one fact
// stored once, and an identity that has never been seen on a dataset correctly
// gets nothing.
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
