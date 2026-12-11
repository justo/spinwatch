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
// The hash covers only the *captured* fields. `process` is derived, so folding
// it in would fork an identity every time enricher logic changed.

import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { commandProgram } from '../commandProgram';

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
	// Hashed, unlike the container columns below: the KB anchors signatures on it,
	// so two units sharing one row would share one verdict (#176).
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

export type CapturedIdentity = Pick<
	IdentityFields,
	'rawProcess' | 'commandLine' | 'parentProcess' | 'containerId' | 'containerName' | 'runtime' | 'userId' | 'cgroupPath'
>;

// Only the program a command line names is hashed (see commandProgram): eBPF captures
// argv for every short-lived exec, and a script run once per file must stay one identity.
export function identityHash(f: CapturedIdentity): string {
	const h = createHash('sha256');
	h.update(
		[
			f.rawProcess,
			commandProgram(f.rawProcess, f.commandLine),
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

// Per-Database memo of hash → row id and which late-arriving facts the row already holds.
// Keyed weakly so test databases are collected with their caches; a long-lived process
// keeps one entry per identity it has seen, which is tens to hundreds.
type Cached = { id: number; known: number };
const caches = new WeakMap<Database, Map<string, Cached>>();

function cacheFor(db: Database): Map<string, Cached> {
	let c = caches.get(db);
	if (!c) {
		c = new Map();
		caches.set(db, c);
	}
	return c;
}

// Facts a first sighting can lack: argv before an exec's own binary load is done, the
// image and verdict before the app registry names a new container.
function knownFacts(f: Pick<IdentityFields, 'commandLine' | 'containerImage' | 'knownCause'>): number {
	return (f.commandLine !== '' ? 1 : 0) | (f.containerImage !== '' ? 2 : 0) | (f.knownCause !== null ? 4 : 0);
}

// Database maintenance replaces the rows behind the memo, so their ids no longer mean the same identity.
export function forgetIdentityIds(db: Database): void {
	caches.delete(db);
}

function refreshIdentity(db: Database, id: number, f: IdentityFields, nowUnix: number): void {
	db.prepare(
		`UPDATE attribution_identities
       SET process = ?, sample_path = CASE WHEN sample_path = '' THEN ? ELSE sample_path END,
           command_line = CASE WHEN command_line = '' THEN ? ELSE command_line END,
           container_image = ?, compose_project = ?, compose_service = ?,
           cgroup_path = ?,
           known_cause = ?, kb_fingerprint = ?, last_seen = ?
     WHERE id = ?`,
	).run(
		f.process,
		f.samplePath,
		f.commandLine,
		f.containerImage,
		f.composeProject,
		f.composeService,
		f.cgroupPath,
		f.knownCause,
		f.kbFingerprint,
		nowUnix,
		id,
	);
}

// upsertIdentity returns the row id for these facts, inserting on first sight.
//
// On a cache hit this is a single Map lookup and no SQL at all, which is the
// steady state: the sampler re-sees the same handful of identities on every
// tick forever. A miss refreshes the derived columns, so an enricher or KB
// change is picked up without waiting for a backfill — that costs one UPDATE
// per identity per process lifetime, not per event. A hit refreshes too, once,
// when it brings a fact the row was first stored without (see knownFacts).
export function upsertIdentity(db: Database, f: IdentityFields, nowUnix: number): number {
	const hash = identityHash(f);
	const cache = cacheFor(db);
	const hit = cache.get(hash);
	const known = knownFacts(f);
	if (hit !== undefined) {
		// Only a sighting that knows everything the row does may refresh it: a later one whose image
		// lookup missed would otherwise blank the image and verdict for the rest of this process.
		if (known & ~hit.known && !(hit.known & ~known)) {
			refreshIdentity(db, hit.id, f, nowUnix);
			hit.known |= known;
		}
		return hit.id;
	}

	const existing = db
		.prepare('SELECT id, command_line FROM attribution_identities WHERE identity_hash = ?')
		.get(hash) as { id: number; command_line: string } | undefined;

	if (existing) {
		// The refresh keeps a stored command line and replaces the rest with these facts.
		refreshIdentity(db, existing.id, f, nowUnix);
		cache.set(hash, { id: existing.id, known: known | (existing.command_line !== '' ? 1 : 0) });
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
	cache.set(hash, { id, known });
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
