import { describe, test, expect } from 'bun:test';
import type { PipelineContext, RawEvent } from '../pipeline';
import { normalize } from '../stages/normalize';
import { enrich } from '../stages/enrich';
import { group } from '../stages/group';

const WAKE = new Date('2026-06-09T12:00:00Z');
const CTX: PipelineContext = { wakeAt: WAKE, windowSeconds: 30, pool: 'tank' };

function ev(p: Partial<RawEvent>): RawEvent {
	return { process: 'x', pid: 1, path: '/mnt/tank/a', op: 'write', at: WAKE.toISOString(), ...p };
}

// Enrichers are exercised through normalize → enrich → group (the enrich stage
// runs before grouping, so the resolved identity drives process_name).
function attribute(events: RawEvent[]) {
	return group(enrich(normalize(events, CTX), CTX), CTX).map(g => ({
		process_name: g.process_name,
		raw_process_name: g.rawProcess,
		enrichment_source: g.enrichmentSource,
	}));
}
describe('generic-name enricher', () => {
	test('python with a script command line → script name', () => {
		const [a] = attribute([ev({ process: 'python', command_line: 'python /app/worker.py --once' })]);
		expect(a!.process_name).toBe('worker.py');
		expect(a!.raw_process_name).toBe('python');
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('python -m module → module name', () => {
		const [a] = attribute([ev({ process: 'python', command_line: 'python -m http.server' })]);
		expect(a!.process_name).toBe('http.server');
	});

	test('generic name with no command line falls back to parent', () => {
		const [a] = attribute([ev({ process: 'sh', command_line: '', parent_process: 'sonarr' })]);
		expect(a!.process_name).toBe('sonarr');
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('specific names pass through untouched', () => {
		// Must be a name the knowledge base does not claim: a recognised program
		// is settled by the KB before the enricher chain runs, so it would report
		// enrichment_source 'knowledge' rather than passing through.
		const [a] = attribute([ev({ process: 'postgres', command_line: 'postgres -D /data' })]);
		expect(a!.process_name).toBe('postgres');
		expect(a!.enrichment_source).toBeNull();
	});
});

// A kernel-truncated comm (#207). `Nimbus Vault Daemon` is 19 chars, so
// /proc/<pid>/comm clips it to the 15-char `Nimbus Vault Da`, and its executable
// path contains spaces — the shape that made a real app surface under the second
// word of its own path.
describe('generic-name enricher: truncated comm', () => {
	const COMM = 'Nimbus Vault Da';
	const EXE = '/usr/lib/nimbusvault/Nimbus Vault Daemon';

	test('comm is clipped at exactly the kernel limit', () => {
		expect(COMM.length).toBe(15);
		expect('Nimbus Vault Daemon'.startsWith(COMM)).toBe(true);
	});

	test('recovers the full name from a space-containing executable path', () => {
		const [a] = attribute([ev({ process: COMM, command_line: EXE })]);
		expect(a!.process_name).toBe('Nimbus Vault Daemon');
		expect(a!.raw_process_name).toBe(COMM);
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('does not mistake a path word for the identity', () => {
		// The regression: argv[1+] scanning returned `Vault` — the second
		// whitespace token of argv[0], not an argument at all.
		const [a] = attribute([ev({ process: COMM, command_line: EXE })]);
		expect(a!.process_name).not.toBe('Vault');
		expect(a!.process_name).not.toBe('Daemon');
	});

	test('trailing arguments do not extend the recovered name', () => {
		const [a] = attribute([ev({ process: COMM, command_line: `${EXE} --config /etc/nimbus.conf` })]);
		expect(a!.process_name).toBe('Nimbus Vault Daemon');
	});

	test('argv[0] from a modern probe settles it without boundary guessing', () => {
		const [a] = attribute([ev({ process: COMM, executable: EXE, command_line: `${EXE} --config /etc/nimbus.conf` })]);
		expect(a!.process_name).toBe('Nimbus Vault Daemon');
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('recovers a long name that has no spaces at all', () => {
		const [a] = attribute([
			ev({ process: 'quillstore-inde', command_line: '/opt/quillstore/quillstore-indexer --scan' }),
		]);
		expect(a!.process_name).toBe('quillstore-indexer');
	});

	test('keeps the truncated comm when nothing corroborates it', () => {
		// Inventing a name is worse than showing an honest truncation.
		const [a] = attribute([ev({ process: COMM, command_line: '', parent_process: 's6-supervise' })]);
		expect(a!.process_name).toBe(COMM);
		expect(a!.enrichment_source).toBeNull();
	});

	test('rejects an executable that does not extend the comm', () => {
		const [a] = attribute([
			ev({ process: COMM, executable: '/opt/unrelated/helper', command_line: '/opt/unrelated/helper' }),
		]);
		expect(a!.process_name).toBe(COMM);
		expect(a!.enrichment_source).toBeNull();
	});

	test('a truncated parent name is not borrowed by an interpreter', () => {
		const [a] = attribute([ev({ process: 'sh', command_line: '', parent_process: COMM })]);
		expect(a!.process_name).not.toBe(COMM);
	});
});

describe('container-fallback enricher', () => {
	test('unknown process with a container name → container', () => {
		const [a] = attribute([ev({ process: 'unknown', container_id: 'abc', container_name: 'nextcloud' })]);
		expect(a!.process_name).toBe('nextcloud');
		expect(a!.enrichment_source).toBe('container');
	});

	test('usable process keeps its name even inside a container', () => {
		const [a] = attribute([ev({ process: 'php-fpm', container_name: 'nextcloud' })]);
		expect(a!.process_name).toBe('php-fpm');
		expect(a!.enrichment_source).toBeNull();
	});
});
