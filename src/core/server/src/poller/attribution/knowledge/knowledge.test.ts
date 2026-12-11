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
	guidance,
	guidanceOnly,
	guidanceById,
	_internal,
} from './registry';
import { matchWith } from './match';
import {
	toMatchInput,
	sourceCitesPinnedRef,
	SIGNATURE_MATCH_KEYS,
	type Guidance,
	type Program,
	type Signature,
} from './types';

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
				expect(SIGNATURE_MATCH_KEYS.some(k => sig[k] !== undefined)).toBe(true);
			}
		}
	});

	// #219: `attribution_audit.matched_signature` stores this id, so it must name
	// one signature unambiguously and read as a word in the identity panel.
	test('signature ids are present, well-formed and unique within their program', () => {
		for (const p of programs) {
			const ids = p.signatures.map(s => s.id);
			for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
			expect(new Set(ids).size).toBe(ids.length);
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
		signatures: [{ id: 's', process: 'x' }],
		fixtures: { match: [], noMatch: [] },
	};

	test('are stable across repeated computation', () => {
		expect(_internal.computeSignatureFingerprint([base])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('do not depend on registration order', () => {
		const other: Program = { ...base, id: 'y', signatures: [{ id: 's', process: 'y' }] };
		expect(_internal.computeSignatureFingerprint([base, other])).toBe(
			_internal.computeSignatureFingerprint([other, base]),
		);
	});

	test('signature fingerprint changes when a signature changes', () => {
		const changed: Program = { ...base, signatures: [{ id: 's', process: 'x', commandLine: /new/ }] };
		expect(_internal.computeSignatureFingerprint([changed])).not.toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('signature fingerprint sees a regex pattern change', () => {
		// JSON.stringify renders every RegExp as {}, which would hide this.
		const a: Program = { ...base, signatures: [{ id: 's', process: 'x', commandLine: /alpha/ }] };
		const b: Program = { ...base, signatures: [{ id: 's', process: 'x', commandLine: /beta/ }] };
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
		const changed: Program = { ...base, signatures: [{ id: 's', process: 'x', commandLine: /new/ }] };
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
			containerImage: [/^img-a/, /^img-b/],
			cgroupPath: ['/system.slice/a.service', '/system.slice/b.service'],
			runtime: ['docker', 'podman'],
			userId: [0, 1000],
			path: [/\/mnt\/one/, /\/mnt\/two/],
			op: ['read', 'write'],
		};

		for (const key of SIGNATURE_MATCH_KEYS) {
			test(`${key} changes the signature fingerprint`, () => {
				const [one, two] = alternatives[key];
				const a: Program = { ...base, signatures: [{ id: 's', [key]: one }] };
				const b: Program = { ...base, signatures: [{ id: 's', [key]: two }] };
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
					id: 's',
					process: 'x',
					verifiedIn: ['TS-25.10.5', 'TS-26.0.0-BETA.2'],
					source: ['https://github.com/truenas/middleware/blob/TS-25.10.5/src/main.py#L42'],
				},
			],
		};
		expect(_internal.computeSignatureFingerprint([annotated])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	// A signature id is not a match key: renaming one changes no verdict, so it
	// must not re-match every stored identity.
	test('renaming a signature id does not move the signature fingerprint', () => {
		const renamed: Program = { ...base, signatures: [{ ...base.signatures[0]!, id: 'renamed' }] };
		expect(_internal.computeSignatureFingerprint([renamed])).toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('reordering signatures does not move the signature fingerprint', () => {
		const one: Signature = { id: 'one', process: 'x' };
		const two: Signature = { id: 'two', process: 'x', runtime: 'docker' };
		const a: Program = { ...base, signatures: [one, two] };
		const b: Program = { ...base, signatures: [two, one] };
		expect(_internal.computeSignatureFingerprint([a])).toBe(_internal.computeSignatureFingerprint([b]));
	});

	test('adding a signature moves the signature fingerprint', () => {
		const added: Program = { ...base, signatures: [...base.signatures, { id: 'more', process: 'x', userId: 0 }] };
		expect(_internal.computeSignatureFingerprint([added])).not.toBe(_internal.computeSignatureFingerprint([base]));
	});

	test('program-level sources do not move either fingerprint', () => {
		const cited: Program = {
			...base,
			sources: ['https://github.com/truenas/samba/blob/TS-25.10.5/source3/smbd/server.c'],
		};
		expect(_internal.computeSignatureFingerprint([cited])).toBe(_internal.computeSignatureFingerprint([base]));
		expect(_internal.computeContentFingerprint([cited])).toBe(_internal.computeContentFingerprint([base]));
	});
});

describe('source citations', () => {
	test('a release tag, a sha and a line anchor all count as pinned', () => {
		const base = 'https://github.com/truenas/middleware/blob';
		expect(sourceCitesPinnedRef(`${base}/TS-25.10.5/src/middlewared/middlewared/main.py#L1381`)).toBe(true);
		expect(sourceCitesPinnedRef(`${base}/TS-26.0.0-BETA.2/src/middlewared/middlewared/utils/prctl.py`)).toBe(true);
		expect(sourceCitesPinnedRef(`${base}/9fceb02d0ae598e95dc970b74767f19372d61af8/src/main.py`)).toBe(true);
	});

	test('a branch permalink is rejected', () => {
		// The whole point: these rot the moment the branch moves.
		const base = 'https://github.com/truenas/middleware/blob';
		expect(sourceCitesPinnedRef(`${base}/master/src/middlewared/middlewared/main.py#L1381`)).toBe(false);
		expect(sourceCitesPinnedRef(`${base}/NAS-137105-25.10-RC.1/src/main.py`)).toBe(false);
	});

	test('every citation in the registry pins its ref', () => {
		const urls = [
			...programs.flatMap(p => [...(p.sources ?? []), ...p.signatures.flatMap(s => s.source ?? [])]),
			...guidanceOnly.flatMap(g => g.sources ?? []),
		];
		// Guard against the assertion passing vacuously if citations get dropped.
		expect(urls.length).toBeGreaterThan(0);
		for (const url of urls) {
			expect(sourceCitesPinnedRef(url)).toBe(true);
		}
	});

	test('a signature carrying evidence names the release it was read at', () => {
		for (const p of programs) {
			for (const sig of p.signatures) {
				if (sig.source?.length) expect(sig.verifiedIn?.length ?? 0).toBeGreaterThan(0);
			}
		}
	});
});

describe('guidance-only entries (#182)', () => {
	test('share one id namespace with programs', () => {
		const ids = guidance.map(g => g.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(guidance.length).toBe(programs.length + guidanceOnly.length);
	});

	test('are resolvable by id but never matchable', () => {
		for (const g of guidanceOnly) {
			expect(guidanceById(g.id)).toBe(g);
			expect(knowledgeIndex.byId.has(g.id)).toBe(false);
		}
	});

	test('do not feed the signature fingerprint, so adding one triggers no re-match', () => {
		expect(signatureFingerprint).toBe(_internal.computeSignatureFingerprint(programs));
		const extra: Guidance = { id: 'new-cause', label: 'New', category: 'system', expected: true, advice: 'a' };
		const withExtra = [...guidance, extra];
		expect(_internal.computeContentFingerprint(withExtra)).not.toBe(contentFingerprint);
		expect(_internal.computeSignatureFingerprint(withExtra.filter(isProgram))).toBe(signatureFingerprint);
	});

	test('are covered by the content fingerprint', () => {
		expect(contentFingerprint).toBe(_internal.computeContentFingerprint(guidance));
		expect(contentFingerprint).not.toBe(_internal.computeContentFingerprint(programs));
	});

	test('each cite a pinned source', () => {
		for (const g of guidanceOnly) expect(g.sources?.length ?? 0).toBeGreaterThan(0);
	});
});

function isProgram(g: Guidance): g is Program {
	return 'signatures' in g;
}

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
