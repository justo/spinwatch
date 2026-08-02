// Registry-wide invariants and per-program fixture grading.
//
// Every program ships its own fixtures; this file grades all of them. Adding a
// program to ./programs therefore needs no new test file — but it cannot skip
// being tested either.

import { describe, test, expect } from 'bun:test';
import { programs, knowledgeIndex, signatureFingerprint, contentFingerprint, _internal } from './registry';
import { matchWith } from './match';
import { toMatchInput, type Program } from './types';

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
});
