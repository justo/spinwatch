import { describe, test, expect } from 'bun:test';
import { buildAttributions } from '../index';
import type { ProbeEvent } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

function ev(p: Partial<ProbeEvent>): ProbeEvent {
	return { process: 'x', pid: 1, path: '/mnt/tank/a', op: 'write', at: WAKE.toISOString(), ...p };
}

// Enrichers are exercised end-to-end through buildAttributions (the enrich stage
// runs before grouping, so the resolved identity drives process_name).
describe('generic-name enricher', () => {
	test('python with a script command line → script name', () => {
		const [a] = buildAttributions(
			[ev({ process: 'python', command_line: 'python /app/worker.py --once' })],
			WAKE,
			30,
			'tank',
		);
		expect(a!.process_name).toBe('worker.py');
		expect(a!.raw_process_name).toBe('python');
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('python -m module → module name', () => {
		const [a] = buildAttributions([ev({ process: 'python', command_line: 'python -m http.server' })], WAKE, 30, 'tank');
		expect(a!.process_name).toBe('http.server');
	});

	test('generic name with no command line falls back to parent', () => {
		const [a] = buildAttributions(
			[ev({ process: 'sh', command_line: '', parent_process: 'sonarr' })],
			WAKE,
			30,
			'tank',
		);
		expect(a!.process_name).toBe('sonarr');
		expect(a!.enrichment_source).toBe('generic_name');
	});

	test('specific names pass through untouched', () => {
		// Must be a name the knowledge base does not claim: a recognised program
		// is settled by the KB before the enricher chain runs, so it would report
		// enrichment_source 'knowledge' rather than passing through.
		const [a] = buildAttributions([ev({ process: 'postgres', command_line: 'postgres -D /data' })], WAKE, 30, 'tank');
		expect(a!.process_name).toBe('postgres');
		expect(a!.enrichment_source).toBeNull();
	});
});

describe('container-fallback enricher', () => {
	test('unknown process with a container name → container', () => {
		const [a] = buildAttributions(
			[ev({ process: 'unknown', container_id: 'abc', container_name: 'nextcloud' })],
			WAKE,
			30,
			'tank',
		);
		expect(a!.process_name).toBe('nextcloud');
		expect(a!.enrichment_source).toBe('container');
	});

	test('usable process keeps its name even inside a container', () => {
		const [a] = buildAttributions([ev({ process: 'php-fpm', container_name: 'nextcloud' })], WAKE, 30, 'tank');
		expect(a!.process_name).toBe('php-fpm');
		expect(a!.enrichment_source).toBeNull();
	});
});

describe('dataset resolution', () => {
	test('path maps to the longest-prefix dataset', () => {
		const [a] = buildAttributions([ev({ process: 'smbd', path: '/mnt/tank/media/film.mkv' })], WAKE, 30, 'tank', {
			mountTable: { '/mnt/tank': 'tank', '/mnt/tank/media': 'tank/media' },
		});
		expect(a!.dataset).toBe('tank/media');
	});
});
