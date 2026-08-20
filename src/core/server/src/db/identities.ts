// Attribution identities (#78).
//
// An identity is "one distinct thing that touches a pool" — the captured /proc
// facts about a process, stored once and referenced by every wake attribution
// and IO session it produced.
//
// The normalisation is what makes the knowledge base practical at any retention
// setting. A year of history holds millions of attribution rows but only
// hundreds of distinct identities, so re-matching after a KB change updates
// hundreds of rows, not millions — and a long command line is stored once
// rather than duplicated across every row that shares it.
//
// The hash covers only the *captured* fields. `process` (the enriched display
// name) is derived from them by the pipeline, so folding it in would fork a new
// identity every time enricher logic changed, rather than updating the existing
// one. `cgroupPath` is captured and hashed; see the note on the field for why it
// is treated differently from the container columns beside it.

import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';

// The identity-defining facts, plus the values derived from them. Built by the
// pipeline (see attribution/stages/group.ts) and handed to persistence.
export type IdentityFields = {
	// Captured — these define the identity and feed the hash.
	rawProcess: string;
	commandLine: string;
	parentProcess: string;
	containerId: string;
	containerName: string;
	runtime: string;
	userId: number | null;
	// The systemd unit / container cgroup this process ran under (#176), already
	// canonicalised by the pipeline.
	//
	// Hashed, unlike the derived container columns below — and the reasoning is
	// the opposite of theirs. Those are properties of `containerId`, which is
	// already here, so hashing them could only fork identities that are the same
	// thing. A cgroup path is an independently captured fact that the knowledge
	// base *matches on*: `cgroupPath` is a first-class signature anchor, so two
	// processes alike in every other field but running under different units get
	// different KB verdicts. Leaving it out of the hash would collapse them into
	// one row that can hold only one verdict, and the first sighting after a
	// restart would decide which — silently mislabelling the other.
	//
	// That bites hardest on exactly the population the anchor exists for: forked
	// workers, which carry neither a distinctive comm nor a useful argv, so the
	// unit is the *only* field telling them apart.
	//
	// The cost is a one-time re-key: every identity that predates this forks on
	// its next sighting, splitting activity totals across the seam. Accepted
	// deliberately while pre-release history is disposable — a wrong attribution
	// is permanent, whereas this is paid once.
	cgroupPath: string;
	// Derived — stored on the row and refreshed, but not part of the hash.
	process: string;
	samplePath: string;
	// Container context (#172). Derived rather than captured on purpose: all
	// three are properties of the container id, which is already in the hash, so
	// hashing them could only fork identities that are the same thing. Keeping
	// them out means an upgrade to a probe that reports them fills the columns
	// in on the existing rows instead of minting duplicates alongside them.
	containerImage: string;
	composeProject: string;
	composeService: string;
	knownCause: string | null;
	// Which knowledge-base revision produced knownCause. Travels with the verdict
	// rather than being imported here, so the db layer never has to reach up into
	// the attribution pipeline for it.
	kbFingerprint: string;
};

export function identityHash(f: IdentityFields): string {
	const h = createHash('sha256');
	h.update(
		[
			f.rawProcess,
			f.commandLine,
			f.parentProcess,
			f.containerId,
			f.containerName,
			f.runtime,
			f.userId ?? '',
			f.cgroupPath,
		].join('\x1f'),
		'utf8',
	);
	return h.digest('hex').slice(0, 32);
}

// Per-Database memo of hash → row id. Keyed weakly so test databases are
// collected with their caches; a long-lived process keeps one entry per
// identity it has seen, which is tens to hundreds.
const caches = new WeakMap<Database, Map<string, number>>();

function cacheFor(db: Database): Map<string, number> {
	let c = caches.get(db);
	if (!c) {
		c = new Map();
		caches.set(db, c);
	}
	return c;
}

// Test hook — drops the memo so a test can observe DB-level behaviour.
export function _resetIdentityCache(db: Database): void {
	caches.delete(db);
}

// upsertIdentity returns the row id for these facts, inserting on first sight.
//
// On a cache hit this is a single Map lookup and no SQL at all, which is the
// steady state: the sampler re-sees the same handful of identities on every
// tick forever. A miss refreshes the derived columns, so an enricher or KB
// change is picked up without waiting for a backfill — that costs one UPDATE
// per identity per process lifetime, not per event.
export function upsertIdentity(db: Database, f: IdentityFields, nowUnix: number): number {
	const hash = identityHash(f);
	const cache = cacheFor(db);
	const hit = cache.get(hash);
	if (hit !== undefined) return hit;

	const existing = db.prepare('SELECT id FROM attribution_identities WHERE identity_hash = ?').get(hash) as
		| { id: number }
		| undefined;

	if (existing) {
		db.prepare(
			`UPDATE attribution_identities
         SET process = ?, sample_path = CASE WHEN sample_path = '' THEN ? ELSE sample_path END,
             container_image = ?, compose_project = ?, compose_service = ?,
             cgroup_path = ?,
             known_cause = ?, kb_fingerprint = ?, last_seen = ?
       WHERE id = ?`,
		).run(
			f.process,
			f.samplePath,
			f.containerImage,
			f.composeProject,
			f.composeService,
			f.cgroupPath,
			f.knownCause,
			f.kbFingerprint,
			nowUnix,
			existing.id,
		);
		cache.set(hash, existing.id);
		return existing.id;
	}

	const result = db
		.prepare(
			`INSERT INTO attribution_identities
         (identity_hash, raw_process, process, command_line, parent_process,
          container_id, container_name, container_image, compose_project,
          compose_service, cgroup_path, runtime, user_id, sample_path,
          known_cause, kb_fingerprint, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			hash,
			f.rawProcess,
			f.process,
			f.commandLine,
			f.parentProcess,
			f.containerId,
			f.containerName,
			f.containerImage,
			f.composeProject,
			f.composeService,
			f.cgroupPath,
			f.runtime,
			f.userId,
			f.samplePath,
			f.knownCause,
			f.kbFingerprint,
			nowUnix,
			nowUnix,
		);

	const id = Number(result.lastInsertRowid);
	cache.set(hash, id);
	return id;
}

export type IdentityRow = {
	id: number;
	identity_hash: string;
	raw_process: string;
	process: string;
	command_line: string;
	parent_process: string;
	container_id: string;
	container_name: string;
	container_image: string;
	compose_project: string;
	compose_service: string;
	cgroup_path: string;
	runtime: string;
	user_id: number | null;
	sample_path: string;
	known_cause: string | null;
	kb_fingerprint: string | null;
	first_seen: number;
	last_seen: number;
};

export function getIdentity(db: Database, id: number): IdentityRow | undefined {
	return db.prepare('SELECT * FROM attribution_identities WHERE id = ?').get(id) as IdentityRow | undefined;
}

export function countIdentities(db: Database): number {
	return Number((db.prepare('SELECT COUNT(*) AS n FROM attribution_identities').get() as { n: number }).n);
}
