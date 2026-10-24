// Matcher mechanics, exercised against synthetic registries so the assertions
// stay true regardless of which real programs happen to be registered.

import { describe, test, expect } from 'bun:test';
import { buildIndex, matchWith, Matcher } from './match';
import { toMatchInput, type Program, type Signature } from './types';

type LooseSignature = Omit<Signature, 'id'> & { id?: string };

function program(p: Omit<Partial<Program>, 'signatures'> & { id: string; signatures: LooseSignature[] }): Program {
	return {
		label: p.id,
		category: 'poller',
		expected: true,
		advice: '',
		fixtures: { match: [], noMatch: [] },
		...p,
		signatures: p.signatures.map((s, i) => ({ ...s, id: s.id ?? `s${i}` })),
	};
}

describe('field matching', () => {
	test('exact string, any-of list, and pattern forms', () => {
		const index = buildIndex([
			program({ id: 'exact', signatures: [{ process: 'alpha' }] }),
			program({ id: 'list', signatures: [{ process: ['beta', 'gamma'] }] }),
			program({ id: 'pattern', signatures: [{ containerName: /^arr-/ }] }),
		]);

		expect(matchWith(index, toMatchInput({ process: 'alpha' }))?.programId).toBe('exact');
		expect(matchWith(index, toMatchInput({ process: 'gamma' }))?.programId).toBe('list');
		expect(matchWith(index, toMatchInput({ containerName: 'arr-sonarr' }))?.programId).toBe('pattern');
		expect(matchWith(index, toMatchInput({ process: 'delta' }))).toBeNull();
	});

	test('all declared fields must match', () => {
		const index = buildIndex([program({ id: 'p', signatures: [{ process: 'a', commandLine: /needle/ }] })]);
		expect(matchWith(index, toMatchInput({ process: 'a', commandLine: 'has needle here' }))?.programId).toBe('p');
		expect(matchWith(index, toMatchInput({ process: 'a', commandLine: 'no match' }))).toBeNull();
	});

	test('a process predicate is satisfied by the raw comm too', () => {
		// A backfilled row whose process_name was rewritten by an enricher still
		// carries the original comm.
		const index = buildIndex([program({ id: 'p', signatures: [{ process: 'asyncio_loop' }] })]);
		expect(matchWith(index, toMatchInput({ process: 'renamed', rawProcess: 'asyncio_loop' }))?.programId).toBe('p');
	});

	test('userId 0 is distinguished from an absent uid', () => {
		const index = buildIndex([program({ id: 'root', signatures: [{ process: 'p', userId: 0 }] })]);
		expect(matchWith(index, toMatchInput({ process: 'p', userId: 0 }))?.programId).toBe('root');
		expect(matchWith(index, toMatchInput({ process: 'p', userId: null }))).toBeNull();
	});
});

describe('precedence', () => {
	const generic = program({ id: 'generic', signatures: [{ process: 'smbd' }] });
	const specific = program({
		id: 'specific',
		signatures: [{ process: 'smbd', path: /\.DS_Store$/, op: 'write' }],
	});

	test('higher specificity wins regardless of registration order', () => {
		const input = toMatchInput({ process: 'smbd', path: '/mnt/tank/x/.DS_Store', op: 'write' });
		expect(matchWith(buildIndex([generic, specific]), input)?.programId).toBe('specific');
		expect(matchWith(buildIndex([specific, generic]), input)?.programId).toBe('specific');
	});

	test('the broad program still wins when the narrow one does not apply', () => {
		const input = toMatchInput({ process: 'smbd', path: '/mnt/tank/file.dat', op: 'read' });
		expect(matchWith(buildIndex([generic, specific]), input)?.programId).toBe('generic');
	});

	test('explicit priority breaks a specificity tie', () => {
		const low = program({ id: 'aaa-low', signatures: [{ process: 'p' }] });
		const high = program({ id: 'zzz-high', priority: 10, signatures: [{ process: 'p' }] });
		expect(matchWith(buildIndex([low, high]), toMatchInput({ process: 'p' }))?.programId).toBe('zzz-high');
	});

	test('equal specificity and priority fall back to program id, not order', () => {
		const a = program({ id: 'aaa', signatures: [{ process: 'p' }] });
		const b = program({ id: 'bbb', signatures: [{ process: 'p' }] });
		expect(matchWith(buildIndex([b, a]), toMatchInput({ process: 'p' }))?.programId).toBe('aaa');
	});

	test('the runner-up is recorded for the audit trail', () => {
		const input = toMatchInput({ process: 'smbd', path: '/mnt/tank/x/.DS_Store', op: 'write' });
		const result = matchWith(buildIndex([generic, specific]), input);
		expect(result?.candidates.map(c => c.id)).toEqual(['specific', 'generic']);
	});

	test('candidates stay empty when only one program matched', () => {
		const result = matchWith(buildIndex([generic]), toMatchInput({ process: 'smbd' }));
		expect(result?.candidates).toEqual([]);
	});

	test('the winning signature id is reported', () => {
		const multi = program({
			id: 'm',
			signatures: [
				{ id: 'bare', process: 'x' },
				{ id: 'docker', process: 'x', runtime: 'docker' },
			],
		});
		const result = matchWith(buildIndex([multi]), toMatchInput({ process: 'x', runtime: 'docker' }));
		expect(result?.signatureId).toBe('docker');
	});

	// #219: the id is what the audit trail stores, so it must not depend on position.
	test('reordering signatures does not change which one is reported', () => {
		const sigs: LooseSignature[] = [
			{ id: 'zeta', process: 'x', userId: 0 },
			{ id: 'alpha', process: 'x', runtime: 'docker' },
		];
		const input = toMatchInput({ process: 'x', userId: 0, runtime: 'docker' });
		const forward = matchWith(buildIndex([program({ id: 'm', signatures: sigs })]), input);
		const reversed = matchWith(buildIndex([program({ id: 'm', signatures: [...sigs].reverse() })]), input);
		expect(forward?.signatureId).toBe('alpha');
		expect(reversed?.signatureId).toBe('alpha');
	});
});

describe('indexing', () => {
	test('literal process and container names are anchored', () => {
		const index = buildIndex([
			program({ id: 'byProcess', signatures: [{ process: ['a', 'b'] }] }),
			program({ id: 'byContainer', signatures: [{ containerName: 'plex' }] }),
		]);
		expect(index.byProcess.get('a')).toHaveLength(1);
		expect(index.byProcess.get('b')).toHaveLength(1);
		expect(index.byContainer.get('plex')).toHaveLength(1);
		expect(index.unanchored).toHaveLength(0);
	});

	test('a pattern-only signature falls to the unanchored tier', () => {
		const index = buildIndex([program({ id: 'p', signatures: [{ commandLine: /rclone/ }] })]);
		expect(index.unanchored).toHaveLength(1);
		// Still matched — just not indexed.
		expect(matchWith(index, toMatchInput({ process: 'anything', commandLine: 'rclone sync' }))?.programId).toBe('p');
	});

	test('an anchored signature is invisible to unrelated process names', () => {
		const index = buildIndex([program({ id: 'p', signatures: [{ process: 'a', commandLine: /.*/ }] })]);
		expect(matchWith(index, toMatchInput({ process: 'unrelated', commandLine: 'anything' }))).toBeNull();
	});

	// #176. A unit-anchored entry normally declares no process and no container
	// name — that is the point of using the unit — so without its own tier it
	// would land in the linear-scan bucket the registry test caps.
	test('a literal cgroup path is anchored rather than left unanchored', () => {
		const index = buildIndex([program({ id: 'unit', signatures: [{ cgroupPath: '/system.slice/zfs-zed.service' }] })]);
		expect(index.byCgroup.get('/system.slice/zfs-zed.service')).toHaveLength(1);
		expect(index.unanchored).toHaveLength(0);
		expect(matchWith(index, toMatchInput({ cgroupPath: '/system.slice/zfs-zed.service' }))?.programId).toBe('unit');
	});

	test('the process name still wins the anchor when both are literal', () => {
		// Order matters only for bucket size, but it is asserted so a future
		// re-ordering is a deliberate change rather than an accident.
		const index = buildIndex([
			program({ id: 'p', signatures: [{ process: 'a', cgroupPath: '/system.slice/a.service' }] }),
		]);
		expect(index.byProcess.get('a')).toHaveLength(1);
		expect(index.byCgroup.size).toBe(0);
		// Reachable either way: the process lookup finds it, and the full
		// predicate then checks the cgroup too.
		expect(matchWith(index, toMatchInput({ process: 'a', cgroupPath: '/system.slice/a.service' }))?.programId).toBe(
			'p',
		);
		expect(matchWith(index, toMatchInput({ process: 'a', cgroupPath: '/system.slice/other.service' }))).toBeNull();
	});

	test('a cgroup path is matched exactly, not by prefix', () => {
		const index = buildIndex([program({ id: 'unit', signatures: [{ cgroupPath: '/system.slice/foo.service' }] })]);
		expect(matchWith(index, toMatchInput({ cgroupPath: '/system.slice/foo.service.d' }))).toBeNull();
		expect(matchWith(index, toMatchInput({ cgroupPath: '/user.slice/system.slice/foo.service' }))).toBeNull();
	});

	test('an empty cgroup path never probes the cgroup tier', () => {
		// '' is the "probe could not read it" value, not a cgroup anyone runs in.
		const index = buildIndex([program({ id: 'unit', signatures: [{ cgroupPath: '' }] })]);
		expect(matchWith(index, toMatchInput({ cgroupPath: '' }))).toBeNull();
	});
});

describe('memoisation', () => {
	const index = buildIndex([program({ id: 'p', signatures: [{ process: 'a' }] })]);

	test('repeated identities are cached', () => {
		const m = new Matcher(index);
		const input = toMatchInput({ process: 'a', commandLine: 'x' });
		expect(m.match(input)?.programId).toBe('p');
		expect(m.match(input)?.programId).toBe('p');
		expect(m.size()).toBe(1);
	});

	test('misses are cached too', () => {
		const m = new Matcher(index);
		m.match(toMatchInput({ process: 'nope' }));
		m.match(toMatchInput({ process: 'nope' }));
		expect(m.size()).toBe(1);
	});

	test('distinct identities get distinct entries', () => {
		const m = new Matcher(index);
		m.match(toMatchInput({ process: 'a', commandLine: 'one' }));
		m.match(toMatchInput({ process: 'a', commandLine: 'two' }));
		expect(m.size()).toBe(2);
	});

	// #176. The cgroup path is identity-stable, so it belongs in the key. If it
	// were left out, two processes alike in every cached field but running under
	// different units would share one verdict — and the second would silently
	// inherit the first's program.
	test('the cgroup path enters the cache key', () => {
		const unitIndex = buildIndex([
			program({ id: 'unit', signatures: [{ process: 'a', cgroupPath: '/system.slice/one.service' }] }),
		]);
		const m = new Matcher(unitIndex);
		expect(m.match(toMatchInput({ process: 'a', cgroupPath: '/system.slice/one.service' }))?.programId).toBe('unit');
		expect(m.match(toMatchInput({ process: 'a', cgroupPath: '/system.slice/two.service' }))).toBeNull();
		expect(m.size()).toBe(2);
	});

	test('the path does not enter the cache key', () => {
		const m = new Matcher(index);
		m.match(toMatchInput({ process: 'a', path: '/mnt/tank/1' }));
		m.match(toMatchInput({ process: 'a', path: '/mnt/tank/2' }));
		expect(m.size()).toBe(1);
	});

	test('event-sensitive candidates bypass the cache entirely', () => {
		const eventIndex = buildIndex([program({ id: 'p', signatures: [{ process: 'a', path: /\.DS_Store$/ }] })]);
		const m = new Matcher(eventIndex);
		expect(m.match(toMatchInput({ process: 'a', path: '/mnt/tank/x/.DS_Store' }))?.programId).toBe('p');
		expect(m.match(toMatchInput({ process: 'a', path: '/mnt/tank/file.dat' }))).toBeNull();
		expect(m.size()).toBe(0);
	});

	test('cached and uncached paths agree', () => {
		const m = new Matcher(index);
		const input = toMatchInput({ process: 'a', commandLine: 'x' });
		expect(m.match(input)).toEqual(matchWith(index, input));
	});
});
