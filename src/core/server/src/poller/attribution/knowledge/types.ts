// Knowledge base — types (#78).
//
// A Program is what we know about one piece of software that touches a pool:
// how to recognise it, what to call it, and what to tell the user about it.
// One file per program under ./programs, registered in ./registry.
//
// Matching is declared as *data*, never a callback. That is what lets the
// registry index signatures by an anchor token at load time, so recognising an
// event costs one map lookup regardless of whether the KB holds 5 programs or
// 500. A predicate function would force every rule to run on every event.

// How a single string field is tested. An exact string, any-of a list, or a
// pattern. Literal forms (string, string[]) can be indexed; a RegExp cannot,
// which is why anchored signatures are strongly preferred — see ./registry.
export type StringMatch = string | string[] | RegExp;

// Where a fact came from: a plain GitHub permalink. Documentation and
// maintenance metadata — never match logic, and deliberately excluded from the
// signature fingerprint (see SIGNATURE_MATCH_KEYS below).
//
// A string rather than a {repo, path, ref, line} object on purpose. The parts
// only ever get reassembled into this URL, so structuring them buys a shape to
// fill in and nothing that reads it. The one property worth enforcing — that
// the ref is pinned — is a regex either way, and `sourceCitesPinnedRef` below
// is what the registry test uses.
//
// Pinned means a tag or a commit sha, never a branch. TrueNAS tags every
// component repo in lockstep with the release (`TS-25.10.5`,
// `TS-26.0.0-BETA.2`), so one tag checks out the matching source across
// middleware, samba, smartmontools and zfs alike. A branch permalink rots the
// moment the branch moves; a tag does not.
//
// Programs whose functionality is split across files or repos simply list
// several — `source` is an array everywhere it appears.
export type SourceUrl = string;

// Matches a github blob permalink whose ref is a TS- release tag or a commit
// sha. Anything pointing at a branch fails, which is the whole point.
const PINNED_BLOB_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/(TS-[\w.-]+|[0-9a-f]{7,40})\/\S+$/;

export function sourceCitesPinnedRef(url: SourceUrl): boolean {
	return PINNED_BLOB_URL.test(url);
}

// One recognition rule. Every field that is present must match (AND); absent
// fields are not tested. A Program may declare several signatures (OR) for the
// different shapes one program presents as.
export type Signature = {
	// Tested against both the enriched process name and the raw comm — at live
	// match time these are the same, but a backfill sees a row where enrichment
	// has already been applied.
	process?: StringMatch;
	commandLine?: RegExp;
	parentProcess?: string | string[];
	containerName?: StringMatch;
	// The process's cgroup, canonicalised by `stages/normalize` — for a systemd
	// service, `/system.slice/<unit>.service`. A stronger anchor than `process`
	// wherever the software runs under a unit: it is not capped at 15 characters,
	// it does not move when a daemon renames its own comm, and it separates two
	// processes that share a binary name but run under different units.
	cgroupPath?: StringMatch;
	runtime?: string;
	userId?: number;
	// Per-event fields. These vary *within* one identity, so a signature using
	// them cannot be memoised and only backfills against a sampled path — see
	// ./match. Use them sparingly.
	path?: RegExp;
	op?: 'read' | 'write';

	// ── Metadata below this line. Never tested, never fingerprinted. ──

	// Release tags this shape was actually read at, newest last. A signature
	// with no entries here was written from inference rather than evidence.
	//
	// Matching is deliberately *not* gated on version: the probe does not know
	// which TrueNAS release it is on, and an unknown version would turn into a
	// miss — worse than a loose match, since recognition is the whole job. Two
	// shapes of one program cannot collide anyway, because they differ in comm
	// by construction. This field exists so that when a release ships we can
	// find every signature that was only ever checked against an older one.
	verifiedIn?: string[];
	source?: SourceUrl[];
};

// The Signature keys that actually affect matching. The signature fingerprint
// hashes *only* these, so adding a metadata field (a citation, a version note)
// cannot trigger a pointless re-match of every stored identity — which is the
// same reasoning that splits the two fingerprints in ./registry.
//
// An allowlist rather than a denylist on purpose: a new *matching* field is
// inert until it is registered here, and a test in ./knowledge.test.ts proves
// every key listed genuinely moves the fingerprint. The failure mode of
// forgetting to add one is a signature change that does not trigger a backfill,
// so treat this list as part of the definition of Signature.
export const SIGNATURE_MATCH_KEYS = [
	'process',
	'commandLine',
	'parentProcess',
	'containerName',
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
	cgroupPath: string;
	runtime: string;
	userId: number | null;
	path: string;
	op: 'read' | 'write';
};

// Fixtures are partial — a test only states the fields it cares about; the rest
// are filled with neutral defaults.
export type MatchFixture = Partial<MatchInput>;

export type Program = {
	// Stable identifier. This is what gets persisted on an identity row, so it
	// must never change once released — the label and advice can be edited
	// freely, since those are rendered from code at read time.
	id: string;
	label: string;
	// Replaces the process name as the attribution's identity when set. This is
	// how `asyncio_loop` becomes `middlewared`.
	displayName?: string;
	category: ProgramCategory;
	// True when this program touching a pool is normal and by design — used to
	// keep expected behaviour out of alarm-shaped UI.
	expected: boolean;
	advice: string;
	docsUrl?: string;
	// General references for the program as a whole — the daemon's entry point,
	// its systemd unit. Per-signature `source` cites the specific fact a shape
	// was derived from; this cites the program. Both are metadata only.
	sources?: SourceUrl[];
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
	signatureIndex: number;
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
		cgroupPath: '',
		runtime: '',
		userId: null,
		path: '',
		op: 'read',
		...partial,
	};
}
