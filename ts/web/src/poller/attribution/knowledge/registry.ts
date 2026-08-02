// Knowledge base — registry (#78).
//
// Adding a program is two lines here plus one file in ./programs. Imports are
// explicit rather than globbed: the registry stays greppable, bundling stays
// deterministic, and the array below is the single place to see everything the
// KB knows.
//
// Two fingerprints are derived from the registry, and the split matters:
//
//   signatureFingerprint — covers ids, priorities and signatures, i.e. anything
//     that could change *which* program an event matches. A change here is what
//     triggers a re-match of stored identities.
//
//   contentFingerprint — covers labels, categories and advice prose. Editing
//     what we *say* about a program never changes what matches, so it must not
//     trigger a backfill; it only drives the "updated guidance" side of the
//     post-upgrade digest.

import { createHash } from 'node:crypto';
import type { Program } from './types';
import { buildIndex, Matcher } from './match';

import { middlewared } from './programs/middlewared';
import { smbd } from './programs/smbd';

export const programs: Program[] = [middlewared, smbd];

export const knowledgeIndex = buildIndex(programs);

// Shared memoised matcher for the live pipeline. A backfill builds its own so a
// long batch run cannot evict the live working set.
export const matcher = new Matcher(knowledgeIndex);

export function programById(id: string): Program | undefined {
	return knowledgeIndex.byId.get(id);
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

function computeSignatureFingerprint(list: Program[]): string {
	return digest(list.map(p => `${p.id}|${p.priority ?? 0}|${stable(p.signatures)}`));
}

// programContentHash is the per-program half of the content fingerprint. Stored
// per program so the post-upgrade digest can say *which* programs got new
// guidance, not merely that something moved.
export function programContentHash(p: Program): string {
	return digest([
		[p.id, p.label, p.displayName ?? '', p.category, String(p.expected), p.advice, p.docsUrl ?? ''].join('|'),
	]);
}

function computeContentFingerprint(list: Program[]): string {
	return digest(list.map(programContentHash));
}

export const signatureFingerprint = computeSignatureFingerprint(programs);
export const contentFingerprint = computeContentFingerprint(programs);

// Exported for tests, which need to fingerprint synthetic registries.
export const _internal = { computeSignatureFingerprint, computeContentFingerprint, stable };
