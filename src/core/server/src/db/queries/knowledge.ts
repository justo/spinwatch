// Post-upgrade knowledge-base digest (#78).
//
// "Since you last looked, we identified 3 processes you were seeing as unknown,
// covering 1,247 events." That moment — the app explaining something that was
// previously a mystery — is the payoff for the whole knowledge base, so it gets
// its own read model.
//
// Two independent change categories feed it, and they are computed differently:
//
//   recognition changed — re-match transitions recorded in attribution_audit by
//     a backfill run. Counted per identity *and* per affected row, because
//     nobody thinks in identities.
//
//   guidance changed — entries whose prose moved without any signature moving,
//     tracked in kb_program_content, guidance-only ones included (#182). No
//     re-match happens for these at all.

import type { Database } from 'bun:sqlite';
import { getDigestSeenAt, setKbState, KB_DIGEST_SEEN_AT } from './kbState';
import { causesWithGuidance } from '../../poller/attribution/causes/guidance';

export type DigestBucket = {
	identities: number;
	events: number;
};

export type KbDigest = {
	since: number;
	// True when the only run in range is the initial import, where everything
	// matches at once. That is not news about an upgrade, so the UI reads it as a
	// first-run state rather than "412 processes identified!".
	initialImport: boolean;
	runs: number;
	lastRunAt: number | null;
	identified: DigestBucket;
	reattributed: DigestBucket;
	// A program that lost a match — a signature was narrowed or removed. Surfaced
	// as a warning rather than counted as progress.
	lost: DigestBucket;
	guidanceUpdated: { programs: number; events: number };
	// True when nothing at all changed, so the UI can render nothing.
	empty: boolean;
};

// bucket aggregates one transition class over the runs in range.
function bucket(db: Database, since: number, predicate: string): DigestBucket {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS identities, COALESCE(SUM(a.rows_affected), 0) AS events
       FROM attribution_audit a
       JOIN kb_backfill_runs r ON r.id = a.run_id
       WHERE r.started_at > ? AND ${predicate}`,
		)
		.get(since) as { identities: number; events: number };
	return { identities: Number(row.identities), events: Number(row.events) };
}

export function getKbDigest(db: Database): KbDigest {
	const since = getDigestSeenAt(db);

	const runs = db
		.prepare('SELECT COUNT(*) AS n, MAX(started_at) AS last FROM kb_backfill_runs WHERE started_at > ?')
		.get(since) as { n: number; last: number | null };

	// The initial import is the run with no prior fingerprint to compare against.
	const initial = db
		.prepare('SELECT COUNT(*) AS n FROM kb_backfill_runs WHERE started_at > ? AND from_fingerprint IS NULL')
		.get(since) as { n: number };

	const identified = bucket(db, since, 'a.old_cause IS NULL AND a.new_cause IS NOT NULL');
	const reattributed = bucket(db, since, 'a.old_cause IS NOT NULL AND a.new_cause IS NOT NULL');
	const lost = bucket(db, since, 'a.old_cause IS NOT NULL AND a.new_cause IS NULL');

	// Guidance: programs reworded since `since`, and how many stored rows carry
	// one of those causes — the "events with new descriptions" count.
	const guidancePrograms = db
		.prepare('SELECT program_id FROM kb_program_content WHERE updated_at > ? AND updated_at > created_at')
		.all(since) as { program_id: string }[];

	let guidanceEvents = 0;
	if (guidancePrograms.length > 0) {
		const placeholders = guidancePrograms.map(() => '?').join(',');
		const row = db
			.prepare(
				`SELECT
           (SELECT COUNT(*) FROM io_sessions s
              JOIN attribution_identities i ON i.id = s.identity_id
             WHERE s.capture_kind <> 'ebpf_io' AND i.known_cause IN (${placeholders}))
         + (SELECT COUNT(*) FROM wake_attributions w
              JOIN attribution_identities i ON i.id = w.identity_id
             WHERE i.known_cause IN (${placeholders})) AS n`,
			)
			.get(...guidancePrograms.map(p => p.program_id), ...guidancePrograms.map(p => p.program_id)) as { n: number };
		guidanceEvents = Number(row.n);

		const causes = guidancePrograms.flatMap(p => causesWithGuidance(p.program_id));
		if (causes.length > 0) {
			const where = causes.map(() => '(source = ? AND process_name = ?)').join(' OR ');
			const causeRow = db
				.prepare(`SELECT COUNT(*) AS n FROM wake_attributions WHERE identity_id IS NULL AND (${where})`)
				.get(...causes.flatMap(c => [c.source, c.name])) as { n: number };
			guidanceEvents += Number(causeRow.n);
		}
	}

	const empty =
		identified.identities === 0 &&
		reattributed.identities === 0 &&
		lost.identities === 0 &&
		guidancePrograms.length === 0;

	return {
		since,
		initialImport: Number(initial.n) > 0,
		runs: Number(runs.n),
		lastRunAt: runs.last ?? null,
		identified,
		reattributed,
		lost,
		guidanceUpdated: { programs: guidancePrograms.length, events: guidanceEvents },
		empty,
	};
}

// dismissKbDigest marks everything up to `now` as seen. Aggregation is by
// timestamp rather than by run id so a user who missed several deploys still
// gets one combined digest instead of only the latest.
export function dismissKbDigest(db: Database, now: number): void {
	setKbState(db, { [KB_DIGEST_SEEN_AT]: String(now) });
}
