// Registry-wide invariants and per-program fixture grading.
//
// Every program ships its own fixtures; this file grades all of them. Adding a
// program to ./programs therefore needs no new test file — but it cannot skip
// being tested either.

import { describe, test, expect } from 'bun:test';
import {
	programs,
	knowledgeIndex,
	signatureFingerprint,
	contentFingerprint,
	programGroups,
	groupOf,
	_internal,
} from './registry';
import { matchWith } from './match';
import { toMatchInput, sourceUrl, SIGNATURE_MATCH_KEYS, type Program, type Signature } from './types';

// The unanchored tier is scanned linearly for every event, so it is the one
// thing that would turn a 500-program KB into a 500-rule scan. Keep it tiny.
const MAX_UNANCHORED = 10;

describe('registry invariants', () => {
	test('program ids are unique', () => {
		const ids = programs.map(p => p.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test('every program declares at least one signature', () => {
		for (const p of programs) {
			expect(p.signatures.length).toBeGreaterThan(0);
		}
	});

	test('every program ships positive and negative fixtures', () => {
		for (const p of programs) {
			expect(p.fixtures.match.length).toBeGreaterThan(0);
			expect(p.fixtures.noMatch.length).toBeGreaterThan(0);
		}
	});

	test('the unanchored tier stays small', () => {
		expect(knowledgeIndex.unanchored.length).toBeLessThanOrEqual(MAX_UNANCHORED);
	});

	test('no signature is empty', () => {
		// An empty signature tests nothing and would match every event.
		for (const p of programs) {
			for (const sig of p.signatures) {
				expect(Object.keys(sig).length).toBeGreaterThan(0);
			}
		}
	});
});

describe('program fixtures', () => {
	for (const program of programs) {
		describe(program.id, () => {
			program.fixtures.match.forEach((fixture, i) => {
				test(`match fixture ${i} is claimed`, () => {
					const result = matchWith(knowledgeIndex, toMatchInput(fixture));
					expect(result?.programId).toBe(program.id);
				});
			});

			// A negative asserts only that *this* program does not claim it —
			// another program legitimately might.
			program.fixtures.noMatch.forEach((fixture, i) => {
				test(`noMatch fixture ${i} is not claimed`, () => {
					const result = matchWith(knowledgeIndex, toMatchInput(fixture));
					expect(result?.programId).not.toBe(program.id);
				});
			});
		});
	}
});

describe('fingerprints', () => {
	const base: Program = {
		id: 'x',
		label: 'X',
		category: 'poller',
		expected: true,
		advice: 'original advice',
		signatures: [{ process: 'x' }],
		fixtures: { match: [], noMatch: [] },
	};

	test('are stable across repeated computation', () => {
		expect(_internal.computeSignatureFingerprint([base])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('do not depend on registration order', () => {
		const other: Program = { ...base, id: 'y', signatures: [{ process: 'y' }] };
		expect(_internal.computeSignatureFingerprint([base, other])).toBe(
			_internal.computeSignatureFingerprint([other, base]),
		);
	});

	test('signature fingerprint changes when a signature changes', () => {
		const changed: Program = { ...base, signatures: [{ process: 'x', commandLine: /new/ }] };
		expect(_internal.computeSignatureFingerprint([changed])).not.toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('signature fingerprint sees a regex pattern change', () => {
		// JSON.stringify renders every RegExp as {}, which would hide this.
		const a: Program = { ...base, signatures: [{ process: 'x', commandLine: /alpha/ }] };
		const b: Program = { ...base, signatures: [{ process: 'x', commandLine: /beta/ }] };
		expect(_internal.computeSignatureFingerprint([a])).not.toBe(_internal.computeSignatureFingerprint([b]));
	});

	test('signature fingerprint ignores prose edits', () => {
		const reworded: Program = { ...base, advice: 'completely rewritten advice', label: 'Renamed' };
		expect(_internal.computeSignatureFingerprint([reworded])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('content fingerprint changes on a prose edit', () => {
		const reworded: Program = { ...base, advice: 'completely rewritten advice' };
		expect(_internal.computeContentFingerprint([reworded])).not.toBe(_internal.computeContentFingerprint([base]));
	});

	test('content fingerprint ignores signature edits', () => {
		const changed: Program = { ...base, signatures: [{ process: 'x', commandLine: /new/ }] };
		expect(_internal.computeContentFingerprint([changed])).toBe(_internal.computeContentFingerprint([base]));
	});

	test('the real registry produces both', () => {
		expect(signatureFingerprint).toMatch(/^[a-f0-9]{16}$/);
		expect(contentFingerprint).toMatch(/^[a-f0-9]{16}$/);
	});

	// The allowlist is only trustworthy if every key on it demonstrably moves
	// the fingerprint. A key that silently did not would mean a real signature
	// edit shipping without the backfill that should follow it.
	describe('SIGNATURE_MATCH_KEYS', () => {
		const alternatives: { [K in (typeof SIGNATURE_MATCH_KEYS)[number]]: [Signature[K], Signature[K]] } = {
			process: ['a', 'b'],
			commandLine: [/alpha/, /beta/],
			parentProcess: ['pa', 'pb'],
			containerName: ['ca', 'cb'],
			runtime: ['docker', 'podman'],
			userId: [0, 1000],
			path: [/\/mnt\/one/, /\/mnt\/two/],
			op: ['read', 'write'],
		};

		for (const key of SIGNATURE_MATCH_KEYS) {
			test(`${key} changes the signature fingerprint`, () => {
				const [one, two] = alternatives[key];
				const a: Program = { ...base, signatures: [{ [key]: one }] };
				const b: Program = { ...base, signatures: [{ [key]: two }] };
				expect(_internal.computeSignatureFingerprint([a])).not.toBe(_internal.computeSignatureFingerprint([b]));
			});
		}
	});

	test('signature metadata does not move the signature fingerprint', () => {
		// Citations and version notes are documentation. Moving the fingerprint
		// for them would re-match every stored identity for nothing.
		const annotated: Program = {
			...base,
			signatures: [
				{
					process: 'x',
					verifiedIn: ['TS-25.10.5', 'TS-26.0.0-BETA.2'],
					source: [{ repo: 'truenas/middleware', path: 'src/main.py', ref: 'TS-25.10.5', line: 42 }],
				},
			],
		};
		expect(_internal.computeSignatureFingerprint([annotated])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('program-level sources do not move either fingerprint', () => {
		const cited: Program = {
			...base,
			sources: [{ repo: 'truenas/samba', path: 'source3/smbd/server.c', ref: 'TS-25.10.5' }],
		};
		expect(_internal.computeSignatureFingerprint([cited])).toBe(_internal.computeSignatureFingerprint([base]));
		expect(_internal.computeContentFingerprint([cited])).toBe(_internal.computeContentFingerprint([base]));
	});
});

describe('source references', () => {
	test('render as a pinned GitHub permalink', () => {
		expect(
			sourceUrl({
				repo: 'truenas/middleware',
				path: 'src/middlewared/middlewared/main.py',
				ref: 'TS-25.10.5',
				line: 1381,
			}),
		).toBe('https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/main.py#L1381');
	});

	test('omit the line anchor when there is no line', () => {
		expect(sourceUrl({ repo: 'truenas/zfs', path: 'README.md', ref: 'TS-26.0.0-BETA.2' })).toBe(
			'https://github.com/truenas/zfs/blob/TS-26.0.0-BETA.2/README.md',
		);
	});

	test('every citation pins a tag or sha rather than a branch', () => {
		// A branch permalink rots the moment the branch moves. TrueNAS tags every
		// component repo in lockstep, so there is always a pinned ref to use.
		const refs = programs.flatMap(p => [...(p.sources ?? []), ...p.signatures.flatMap(s => s.source ?? [])]);
		for (const ref of refs) {
			expect(ref.ref).toMatch(/^(TS-|[0-9a-f]{7,40}$)/);
			expect(ref.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
		}
	});
});

describe('program taxonomy', () => {
	test('every program belongs to exactly one group', () => {
		const seen = new Map<string, string>();
		for (const [group, list] of Object.entries(programGroups)) {
			for (const p of list) {
				expect(seen.has(p.id)).toBe(false);
				seen.set(p.id, group);
			}
		}
		expect(seen.size).toBe(programs.length);
	});

	test('groupOf resolves every registered program', () => {
		for (const p of programs) {
			expect(groupOf.get(p.id)).toBeDefined();
		}
	});
});
