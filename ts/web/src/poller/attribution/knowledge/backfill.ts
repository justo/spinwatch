// Knowledge-base re-attribution (#78).
//
// The knowledge base is code, so it can only change when a new build is
// deployed — and a deploy is a restart. Boot is therefore exactly the right
// trigger, and no scheduled job is needed.
//
// Nothing is ever written off as unmatchable. Every identity is re-evaluated
// whenever the KB changes, including ones that previously matched nothing, and
// including ones that already matched — a newly added, more specific program
// must be able to take a match away from a broader one. What is skipped is only
// work already done: a verdict is a pure function of (captured facts, KB
// revision), the facts are immutable once written, and the revision is captured
// in the fingerprint, so "already evaluated at this fingerprint" means
// "re-running would produce an identical answer".
//
// Because identities are normalised, this touches hundreds of rows rather than
// the millions of attribution rows referencing them — which is what keeps it
// fast enough to run inline at boot however high retention is set.

import type { Database } from 'bun:sqlite';
import type { IdentityRow } from '../../../db/identities';
import { getConfig } from '../../../db';
import { upsertConfig } from '../../../db/queries/config';
import { knowledgeIndex, signatureFingerprint, contentFingerprint } from './registry';
import { Matcher } from './match';
import type { Match } from './types';

export const SIGNATURE_FINGERPRINT_KEY = 'kb_signature_fingerprint';
export const CONTENT_FINGERPRINT_KEY = 'kb_content_fingerprint';

// Keyset pagination, not a repeated `WHERE kb_fingerprint IS NOT ?` scan: that
// predicate cannot use an index, so each chunk would rescan the rows already
// done and the pass would be quadratic. Ordering by primary key keeps it linear.
const CHUNK = 500;

export type BackfillResult = {
	runId: number;
	evaluated: number;
	changed: number;
	fromFingerprint: string | null;
	toFingerprint: string;
};

export type BackfillTrigger = 'boot' | 'manual';

// rematchIdentities re-evaluates every identity not already judged at the
// current fingerprint, recording each transition in attribution_audit.
export function rematchIdentities(
	db: Database,
	opts: { trigger: BackfillTrigger; now?: number; chunkSize?: number } = { trigger: 'manual' },
): BackfillResult {
	const now = opts.now ?? Math.floor(Date.now() / 1000);
	const chunk = opts.chunkSize ?? CHUNK;
	const stored = getConfig(db)[SIGNATURE_FINGERPRINT_KEY] ?? null;

	const runId = Number(
		db
			.prepare(
				`INSERT INTO kb_backfill_runs (started_at, trigger, from_fingerprint, to_fingerprint)
         VALUES (?, ?, ?, ?)`,
			)
			.run(now, opts.trigger, stored, signatureFingerprint).lastInsertRowid,
	);

	// A private matcher: a long batch run must not evict the live pipeline's
	// working set.
	const matcher = new Matcher(knowledgeIndex);

	const select = db.prepare(
		`SELECT * FROM attribution_identities
      WHERE id > ? AND kb_fingerprint IS NOT ?
      ORDER BY id LIMIT ?`,
	);
	const markUnchanged = db.prepare('UPDATE attribution_identities SET kb_fingerprint = ? WHERE id = ?');
	const applyChange = db.prepare('UPDATE attribution_identities SET known_cause = ?, kb_fingerprint = ? WHERE id = ?');
	const insertAudit = db.prepare(
		`INSERT INTO attribution_audit
       (run_id, identity_id, at, kb_fingerprint, old_cause, new_cause,
        matched_signature, candidates, rows_affected)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);

	let cursor = 0;
	let evaluated = 0;
	let changed = 0;

	for (;;) {
		const rows = select.all(cursor, signatureFingerprint, chunk) as IdentityRow[];
		if (rows.length === 0) break;

		db.transaction(() => {
			for (const row of rows) {
				cursor = row.id;
				evaluated++;

				const match = matcher.match(matchInputFor(row));
				const newCause = match?.programId ?? null;

				if (newCause === row.known_cause) {
					markUnchanged.run(signatureFingerprint, row.id);
					continue;
				}

				changed++;
				applyChange.run(newCause, signatureFingerprint, row.id);
				insertAudit.run(
					runId,
					row.id,
					now,
					signatureFingerprint,
					row.known_cause,
					newCause,
					match?.signatureIndex ?? null,
					serializeCandidates(match),
					blastRadius(db, row.id),
				);
			}
		})();

		if (rows.length < chunk) break;
	}

	db.prepare(
		'UPDATE kb_backfill_runs SET finished_at = ?, identities_evaluated = ?, identities_changed = ? WHERE id = ?',
	).run(now, evaluated, changed, runId);

	upsertConfig(db, {
		[SIGNATURE_FINGERPRINT_KEY]: signatureFingerprint,
		[CONTENT_FINGERPRINT_KEY]: contentFingerprint,
	});

	return { runId, evaluated, changed, fromFingerprint: stored, toFingerprint: signatureFingerprint };
}

// A stored identity row read back as matcher input. `sample_path` is a single
// representative of the many paths this identity touched, so a path-anchored
// signature backfills approximately where it matches live exactly — the reason
// to use path predicates sparingly.
function matchInputFor(row: IdentityRow) {
	return {
		process: row.process,
		rawProcess: row.raw_process,
		commandLine: row.command_line,
		parentProcess: row.parent_process,
		containerName: row.container_name,
		runtime: row.runtime,
		userId: row.user_id,
		path: row.sample_path,
		op: 'read' as const,
	};
}

function serializeCandidates(match: Match | null): string | null {
	if (!match || match.candidates.length === 0) return null;
	return JSON.stringify(match.candidates);
}

// How many stored rows this one identity change relabels. Recorded so the size
// of a re-attribution is visible without having to reconstruct it later.
function blastRadius(db: Database, identityId: number): number {
	const row = db
		.prepare(
			`SELECT
         (SELECT COUNT(*) FROM io_sessions       WHERE identity_id = ?1) +
         (SELECT COUNT(*) FROM wake_attributions WHERE identity_id = ?1) AS n`,
		)
		.get(identityId) as { n: number };
	return Number(row.n);
}

// needsRematch reports whether the stored signature fingerprint differs from the
// running build's. False on the overwhelming majority of boots, where this is
// the entire cost of the feature.
export function needsRematch(db: Database): boolean {
	return (getConfig(db)[SIGNATURE_FINGERPRINT_KEY] ?? null) !== signatureFingerprint;
}

// contentChanged reports whether the prose (labels, categories, advice) moved
// without any matching behaviour changing. Drives the "updated guidance" half of
// the post-upgrade digest, and never triggers a re-match.
export function contentChanged(db: Database): boolean {
	return (getConfig(db)[CONTENT_FINGERPRINT_KEY] ?? null) !== contentFingerprint;
}

type Logger = { info: (msg: string, fields?: Record<string, unknown>) => void };

// runKbBackfillOnBoot is the boot entry point: a single config comparison when
// nothing changed, a re-match when it did.
export function runKbBackfillOnBoot(db: Database, log: Logger): BackfillResult | null {
	if (!needsRematch(db)) {
		// Prose may still have moved on its own.
		if (contentChanged(db)) upsertConfig(db, { [CONTENT_FINGERPRINT_KEY]: contentFingerprint });
		return null;
	}
	const result = rematchIdentities(db, { trigger: 'boot' });
	log.info('knowledge base re-match complete', {
		evaluated: result.evaluated,
		changed: result.changed,
		fingerprint: result.toFingerprint,
	});
	return result;
}
