// Knowledge base — registry (#78).
//
// Adding a program is one file under ./programs/<group>/ plus one line in that
// group's barrel. Imports stay explicit rather than globbed: the registry stays
// greppable and bundling stays deterministic. ./programs composes the groups —
// see the comment there for why the taxonomy is by origin.
//
// Two fingerprints are derived from the registry, and the split matters:
//
//   signatureFingerprint — covers program ids, priorities and each signature's
//     match keys (not its id, not its position), i.e. anything that could
//     change *which* program an event matches. A change here is what triggers
//     a re-match of stored identities.
//
//   contentFingerprint — covers labels, categories and advice prose of every
//     Guidance entry, guidance-only ones included (#182). Editing what we *say*
//     never changes what matches, so it must not trigger a backfill; it only
//     drives the "updated guidance" side of the post-upgrade digest.

import { createHash } from 'node:crypto';
import { SIGNATURE_MATCH_KEYS, type Guidance, type Program, type Signature } from './types';
import { buildIndex, Matcher } from './match';
import { allPrograms } from './programs';
import { guidanceOnly } from './guidance';

export { programGroups, groupOf, type ProgramGroup } from './programs';
export { guidanceOnly };

export const programs: Program[] = allPrograms;

export const guidance: Guidance[] = [...programs, ...guidanceOnly];

export const knowledgeIndex = buildIndex(programs);

const guidanceIndex = new Map(guidance.map(g => [g.id, g]));

// Shared memoised matcher for the live pipeline. A backfill builds its own so a
// long batch run cannot evict the live working set.
export const matcher = new Matcher(knowledgeIndex);

export function programById(id: string): Program | undefined {
	return knowledgeIndex.byId.get(id);
}

export function guidanceById(id: string): Guidance | undefined {
	return guidanceIndex.get(id);
}

// The one shape the API serves guidance in, whether a match or a static id found it.
export type GuidanceView = {
	id: string;
	label: string;
	category: string;
	expected: boolean;
	advice: string;
	docs_url: string | null;
	sources: string[];
};

export function guidanceView(g: Guidance): GuidanceView {
	return {
		id: g.id,
		label: g.label,
		category: g.category,
		expected: g.expected,
		advice: g.advice,
		docs_url: g.docsUrl ?? null,
		sources: g.sources ?? [],
	};
}

// stable renders a value deterministically, including the RegExp and undefined
// cases JSON.stringify silently mangles (a RegExp serialises to `{}`, which
// would make every pattern change invisible to the fingerprint).
function stable(v: unknown): string {
	if (v === undefined) return 'u';
	if (v === null) return 'n';
	if (v instanceof RegExp) return `r:${v.source}:${v.flags}`;
	if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
	if (typeof v === 'object') {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map(k => `${k}:${stable(o[k])}`)
			.join(',')}}`;
	}
	return `${typeof v}:${String(v)}`;
}

function digest(parts: string[]): string {
	const h = createHash('sha256');
	// Sorted so registration order can never move a fingerprint.
	for (const p of [...parts].sort()) h.update(p, 'utf8');
	return h.digest('hex').slice(0, 16);
}

// matchKeysOnly strips a signature down to the fields that actually decide a
// match. Without it, hashing the whole object would make a citation edit or a
// new `verifiedIn` tag look like a signature change and trigger a full
// re-match of every stored identity — the same mistake the two-fingerprint
// split above exists to avoid, reintroduced one level down.
function matchKeysOnly(sig: Signature): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of SIGNATURE_MATCH_KEYS) {
		if (sig[key] !== undefined) out[key] = sig[key];
	}
	return out;
}

// Signatures are sorted because the matcher no longer cares where one sits in its
// array (#219), so reordering them must not trigger a backfill either.
function computeSignatureFingerprint(list: Program[]): string {
	return digest(
		list.map(p => `${p.id}|${p.priority ?? 0}|[${p.signatures.map(matchKeysOnly).map(stable).sort().join(',')}]`),
	);
}

// guidanceContentHash is the per-entry half of the content fingerprint. Stored
// per entry so the post-upgrade digest can say *which* entries got new
// guidance, not merely that something moved.
export function guidanceContentHash(g: Guidance): string {
	return digest([
		[g.id, g.label, g.displayName ?? '', g.category, String(g.expected), g.advice, g.docsUrl ?? ''].join('|'),
	]);
}

function computeContentFingerprint(list: Guidance[]): string {
	return digest(list.map(guidanceContentHash));
}

export const signatureFingerprint = computeSignatureFingerprint(programs);
export const contentFingerprint = computeContentFingerprint(guidance);

// Exported for tests, which need to fingerprint synthetic registries.
export const _internal = { computeSignatureFingerprint, computeContentFingerprint, stable };
