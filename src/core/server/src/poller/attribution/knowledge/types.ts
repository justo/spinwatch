// Knowledge base types (#78). A Program is Guidance (what to call it, what to
// tell the user) plus how to recognise it; ./guidance holds the rest (#182).
//
// The design rules these types encode — data not callbacks, pinned citations,
// version-independent matching, the fingerprint allowlist — are set out in the
// `src/poller/attribution/knowledge/` row of src/core/server/AGENTS.md.

// An exact string, any-of a list, or a pattern. The literal forms can be
// indexed; a RegExp cannot, which is why anchored signatures are preferred.
export type StringMatch = string | string[] | RegExp;

// A plain GitHub permalink. Documentation only — never match logic, and
// excluded from the signature fingerprint. `source` is an array everywhere, for
// programs split across files or repos.
export type SourceUrl = string;

// A branch permalink rots the moment the branch moves, so only a TS- release
// tag or a commit sha passes.
const PINNED_BLOB_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/(TS-[\w.-]+|[0-9a-f]{7,40})\/\S+$/;

export function sourceCitesPinnedRef(url: SourceUrl): boolean {
	return PINNED_BLOB_URL.test(url);
}

// One recognition rule. Every field that is present must match (AND); absent
// fields are not tested. A Program may declare several signatures (OR) for the
// different shapes one program presents as.
export type Signature = {
	// Stable within its program; `attribution_audit.matched_signature` stores it,
	// so a released id is never reused for a different shape (#219). Metadata:
	// never tested, never fingerprinted, only the within-program tie-break.
	id: string;
	// Tested against both the enriched process name and the raw comm — at live
	// match time these are the same, but a backfill sees a row where enrichment
	// has already been applied.
	process?: StringMatch;
	commandLine?: RegExp;
	parentProcess?: string | string[];
	containerName?: StringMatch;
	// The image TrueNAS's app registry reports for the container; empty when it named none.
	containerImage?: RegExp;
	// Canonicalised by `stages/normalize`; for a systemd service,
	// `/system.slice/<unit>.service`. A stronger anchor than `process` wherever
	// the software runs under a unit: not capped at 15 characters, unmoved when a
	// daemon renames its own comm, and it separates two processes sharing a
	// binary name under different units.
	cgroupPath?: StringMatch;
	runtime?: string;
	userId?: number;
	// Per-event fields. These vary *within* one identity, so a signature using
	// them cannot be memoised and only backfills against a sampled path — see
	// ./match. Use them sparingly.
	path?: RegExp;
	op?: 'read' | 'write';

	// ── Metadata below this line. Never tested, never fingerprinted. ──

	// Release tags this shape was actually read at, newest last; an empty one was
	// written from inference rather than evidence. Never consulted when matching
	// — it exists so a new release can be checked against every signature only
	// ever verified on an older one.
	verifiedIn?: string[];
	source?: SourceUrl[];
};

// An allowlist, so a new *matching* field is inert until registered here. The
// failure mode of forgetting one is a signature change that never triggers a
// backfill, so treat this as part of the definition of Signature.
export const SIGNATURE_MATCH_KEYS = [
	'process',
	'commandLine',
	'parentProcess',
	'containerName',
	'containerImage',
	'cgroupPath',
	'runtime',
	'userId',
	'path',
	'op',
] as const satisfies readonly (keyof Signature)[];

// Broad grouping for the UI. Drives how an attribution is presented, not how
// it is matched.
export type ProgramCategory = 'poller' | 'indexer' | 'backup' | 'media-scan' | 'client' | 'system';

// The event fields a signature can test, flattened. Built from a pipeline event
// at live-match time, or from a stored identity row during a backfill.
export type MatchInput = {
	process: string;
	rawProcess: string;
	commandLine: string;
	parentProcess: string;
	containerName: string;
	containerImage: string;
	cgroupPath: string;
	runtime: string;
	userId: number | null;
	path: string;
	op: 'read' | 'write';
};

// Fixtures are partial — a test only states the fields it cares about; the rest
// are filled with neutral defaults.
export type MatchFixture = Partial<MatchInput>;

// What we say about something once identified (#182). A non-file cause reaches
// its entry by a static id, never a match.
export type Guidance = {
	// Stable identifier. A program's is persisted on identity rows, so it must
	// never change once released — the prose can be edited freely, since it is
	// rendered from code at read time.
	id: string;
	label: string;
	// Replaces the process name as the attribution's identity when set. This is
	// how `asyncio_loop` becomes `middlewared`.
	displayName?: string;
	category: ProgramCategory;
	// True when touching a pool is normal and by design here — used to keep
	// expected behaviour out of alarm-shaped UI.
	expected: boolean;
	advice: string;
	docsUrl?: string;
	// General references for the entry as a whole — a daemon's entry point, its
	// systemd unit. Per-signature `source` cites the specific fact a shape was
	// derived from; this cites the entry. Both are metadata only.
	sources?: SourceUrl[];
};

// Guidance, plus the machinery for working out *which* guidance applies.
export type Program = Guidance & {
	// Tie-break only, when two programs match with equal specificity. Leave unset
	// unless there is a genuine conflict; specificity resolves nearly everything.
	priority?: number;
	signatures: Signature[];
	// Every program carries its own evidence. The shared registry test asserts
	// each `match` fixture is claimed by this program and each `noMatch` fixture
	// is not — so adding a program is one file, graded automatically.
	fixtures: {
		match: MatchFixture[];
		noMatch: MatchFixture[];
	};
};

// A resolved match. `candidates` is only populated when more than one program
// matched, so the audit trail can show what was beaten and by how much.
export type Match = {
	programId: string;
	signatureId: string;
	specificity: number;
	candidates: MatchCandidate[];
};

export type MatchCandidate = {
	id: string;
	specificity: number;
};

// Neutral defaults so a fixture (or a partially-populated identity row) can be
// matched without every caller spelling out all ten fields.
export function toMatchInput(partial: MatchFixture): MatchInput {
	return {
		process: '',
		rawProcess: '',
		commandLine: '',
		parentProcess: '',
		containerName: '',
		containerImage: '',
		cgroupPath: '',
		runtime: '',
		userId: null,
		path: '',
		op: 'read',
		...partial,
	};
}
