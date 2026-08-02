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
	runtime?: string;
	userId?: number;
	// Per-event fields. These vary *within* one identity, so a signature using
	// them cannot be memoised and only backfills against a sampled path — see
	// ./match. Use them sparingly.
	path?: RegExp;
	op?: 'read' | 'write';
};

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
// matched without every caller spelling out all nine fields.
export function toMatchInput(partial: MatchFixture): MatchInput {
	return {
		process: '',
		rawProcess: '',
		commandLine: '',
		parentProcess: '',
		containerName: '',
		runtime: '',
		userId: null,
		path: '',
		op: 'read',
		...partial,
	};
}
