// Knowledge base — indexing and matching (#78).
//
// Two mechanisms keep this O(1)-ish per event no matter how large the KB grows:
//
//   1. Anchor index. Every signature is bucketed at build time by its most
//      selective literal field (process name, else container name). Matching an
//      event is a map lookup that yields ~0-1 candidate signatures, which are
//      then fully evaluated. Only signatures with no literal anchor land in the
//      `unanchored` tier, which *is* scanned linearly — the registry test caps
//      how many of those may exist, so the KB cannot silently degrade into a
//      linear scan.
//
//   2. Memoisation. The same identities recur on every sampler tick forever, so
//      verdicts are cached on the identity-stable fields. Signatures that test
//      per-event fields (path, op) bypass the cache, since those vary within a
//      single identity and would make the key useless.

import type { Match, MatchCandidate, MatchInput, Program, Signature, StringMatch } from './types';

// An entry in the index: the signature, which program owns it, and its specificity.
type Entry = {
	program: Program;
	signature: Signature;
	specificity: number;
	// True when this signature tests path or op. Such a match is not cacheable.
	usesEventFields: boolean;
};

export type KnowledgeIndex = {
	byProcess: Map<string, Entry[]>;
	byContainer: Map<string, Entry[]>;
	byCgroup: Map<string, Entry[]>;
	unanchored: Entry[];
	programs: Program[];
	byId: Map<string, Program>;
};

// Fields a signature may declare, used for specificity counting.
const SIGNATURE_FIELDS: (keyof Signature)[] = [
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
];

// literals returns the indexable tokens of a StringMatch, or null when it is a
// pattern (patterns cannot be bucketed).
function literals(m: StringMatch | undefined): string[] | null {
	if (m === undefined) return null;
	if (typeof m === 'string') return [m];
	if (Array.isArray(m)) return m;
	return null; // RegExp
}

function specificityOf(sig: Signature): number {
	return SIGNATURE_FIELDS.reduce((n, f) => (sig[f] === undefined ? n : n + 1), 0);
}

export function buildIndex(programs: Program[]): KnowledgeIndex {
	const byProcess = new Map<string, Entry[]>();
	const byContainer = new Map<string, Entry[]>();
	const byCgroup = new Map<string, Entry[]>();
	const unanchored: Entry[] = [];
	const byId = new Map<string, Program>();

	const push = (map: Map<string, Entry[]>, key: string, entry: Entry) => {
		const list = map.get(key);
		if (list) list.push(entry);
		else map.set(key, [entry]);
	};

	for (const program of programs) {
		byId.set(program.id, program);
		program.signatures.forEach(signature => {
			const entry: Entry = {
				program,
				signature,
				specificity: specificityOf(signature),
				usesEventFields: signature.path !== undefined || signature.op !== undefined,
			};

			// Anchor on the process name when it is literal; else the container
			// name; else the cgroup path; else accept the linear-scan tier.
			//
			// The cgroup tier is last of the three so that adding it moved no
			// existing signature between tiers — correctness does not depend on
			// the order (every tier is probed on lookup), only bucket size does.
			// It earns its place on the signatures that declare *no* process and
			// no container name, which is the normal shape for a unit-anchored
			// entry: those used to fall to `unanchored` and be scanned linearly.
			const processKeys = literals(signature.process);
			if (processKeys) {
				for (const k of processKeys) push(byProcess, k, entry);
				return;
			}
			const containerKeys = literals(signature.containerName);
			if (containerKeys) {
				for (const k of containerKeys) push(byContainer, k, entry);
				return;
			}
			const cgroupKeys = literals(signature.cgroupPath);
			if (cgroupKeys) {
				for (const k of cgroupKeys) push(byCgroup, k, entry);
				return;
			}
			unanchored.push(entry);
		});
	}

	return { byProcess, byContainer, byCgroup, unanchored, programs, byId };
}

function matchesString(m: StringMatch, value: string): boolean {
	if (typeof m === 'string') return m === value;
	if (Array.isArray(m)) return m.includes(value);
	return m.test(value);
}

// A process predicate is satisfied by either the enriched name or the raw comm:
// live matching sees them identical, but a backfill reads a row whose
// process_name may already carry an enricher's rewrite.
function matchesProcess(m: StringMatch, input: MatchInput): boolean {
	return matchesString(m, input.process) || matchesString(m, input.rawProcess);
}

function satisfies(sig: Signature, input: MatchInput): boolean {
	if (sig.process !== undefined && !matchesProcess(sig.process, input)) return false;
	if (sig.commandLine !== undefined && !sig.commandLine.test(input.commandLine)) return false;
	if (sig.parentProcess !== undefined && !matchesString(sig.parentProcess, input.parentProcess)) return false;
	if (sig.containerName !== undefined && !matchesString(sig.containerName, input.containerName)) return false;
	if (sig.containerImage !== undefined && !sig.containerImage.test(input.containerImage)) return false;
	if (sig.cgroupPath !== undefined && !matchesString(sig.cgroupPath, input.cgroupPath)) return false;
	if (sig.runtime !== undefined && sig.runtime !== input.runtime) return false;
	if (sig.userId !== undefined && sig.userId !== input.userId) return false;
	if (sig.path !== undefined && !sig.path.test(input.path)) return false;
	if (sig.op !== undefined && sig.op !== input.op) return false;
	return true;
}

// candidatesFor collects the index entries worth evaluating for this input.
// Duplicates are possible (a signature anchored on a name that equals both the
// process and the raw comm), so entries are de-duplicated.
function candidatesFor(index: KnowledgeIndex, input: MatchInput): Entry[] {
	const out: Entry[] = [];
	const seen = new Set<Entry>();
	const take = (list: Entry[] | undefined) => {
		if (!list) return;
		for (const e of list) {
			if (seen.has(e)) continue;
			seen.add(e);
			out.push(e);
		}
	};
	take(index.byProcess.get(input.process));
	if (input.rawProcess !== input.process) take(index.byProcess.get(input.rawProcess));
	if (input.containerName !== '') take(index.byContainer.get(input.containerName));
	if (input.cgroupPath !== '') take(index.byCgroup.get(input.cgroupPath));
	take(index.unanchored);
	return out;
}

// matchWith resolves the winning program for one input.
//
// Precedence is by specificity — the signature that tested the most fields
// wins, so `{process:'smbd', path:/\.DS_Store$/}` beats a bare `{process:'smbd'}`
// without either program knowing the other exists. Ties break on explicit
// `priority`, then on program id, then on signature id, so the result never
// depends on registration order or on a signature's position in its array.
export function matchWith(index: KnowledgeIndex, input: MatchInput): Match | null {
	return resolve(candidatesFor(index, input), input);
}

// resolve evaluates an already-collected candidate set. Split out so the
// memoised path can collect candidates once and reuse them for both the
// cacheability check and the match itself.
function resolve(candidates: Entry[], input: MatchInput): Match | null {
	if (candidates.length === 0) return null;

	let best: Entry | null = null;
	// Best specificity seen per program, for the audit trail.
	const perProgram = new Map<string, number>();

	for (const entry of candidates) {
		if (!satisfies(entry.signature, input)) continue;

		const prior = perProgram.get(entry.program.id);
		if (prior === undefined || entry.specificity > prior) {
			perProgram.set(entry.program.id, entry.specificity);
		}
		if (best === null || beats(entry, best)) best = entry;
	}

	if (best === null) return null;

	const candidateList: MatchCandidate[] =
		perProgram.size > 1
			? [...perProgram.entries()]
					.map(([id, specificity]) => ({ id, specificity }))
					.sort((a, b) => b.specificity - a.specificity || a.id.localeCompare(b.id))
			: [];

	return {
		programId: best.program.id,
		signatureId: best.signature.id,
		specificity: best.specificity,
		candidates: candidateList,
	};
}

function beats(a: Entry, b: Entry): boolean {
	if (a.specificity !== b.specificity) return a.specificity > b.specificity;
	const ap = a.program.priority ?? 0;
	const bp = b.program.priority ?? 0;
	if (ap !== bp) return ap > bp;
	if (a.program.id !== b.program.id) return a.program.id < b.program.id;
	return a.signature.id < b.signature.id;
}

// ── Memoised matching ────────────────────────────────────────────────────────

// Bounded so pathological identity churn (a fork-bomb workload, a process that
// rewrites its own argv) cannot grow the cache without limit. Cleared wholesale
// rather than evicted one-by-one — the working set is normally tens of entries,
// so a clear is rare and an LRU would cost more than it saves.
const CACHE_LIMIT = 2_000;

export class Matcher {
	private readonly index: KnowledgeIndex;
	private readonly cache = new Map<string, Match | null>();

	constructor(index: KnowledgeIndex) {
		this.index = index;
	}

	match(input: MatchInput): Match | null {
		const candidates = candidatesFor(this.index, input);

		// A candidate that tests per-event fields makes the verdict depend on the
		// path, which varies within an identity — evaluate it directly rather than
		// poisoning the cache with per-file keys.
		if (candidates.some(e => e.usesEventFields)) return resolve(candidates, input);

		const key = cacheKey(input);
		const hit = this.cache.get(key);
		if (hit !== undefined) return hit;

		const result = resolve(candidates, input);
		if (this.cache.size >= CACHE_LIMIT) this.cache.clear();
		this.cache.set(key, result);
		return result;
	}

	// Test/diagnostic hook.
	size(): number {
		return this.cache.size;
	}
}

// Identity-stable fields only. \x1f is the ASCII unit separator, so no field
// value can forge a boundary.
function cacheKey(i: MatchInput): string {
	return `${i.process}\x1f${i.rawProcess}\x1f${i.commandLine}\x1f${i.parentProcess}\x1f${i.containerName}\x1f${i.containerImage}\x1f${i.cgroupPath}\x1f${i.runtime}\x1f${i.userId ?? ''}`;
}
