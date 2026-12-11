// The knowledge base as it behaves inside the pipeline: annotation, identity
// resolution, and the grouping consequences of both.

import { describe, test, expect } from 'bun:test';
import { buildAttributions } from '../index';
import { normalize } from '../stages/normalize';
import { enrich } from '../stages/enrich';
import { group } from '../stages/group';
import type { PipelineContext } from '../pipeline';
import type { ProbeEvent } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const CTX: PipelineContext = { wakeAt: WAKE, windowSeconds: 30, pool: 'tank' };

function ev(p: Partial<ProbeEvent>): ProbeEvent {
	return { process: 'x', pid: 1, path: '/mnt/tank/a', op: 'read', at: WAKE.toISOString(), ...p };
}

function groupsOf(events: ProbeEvent[]) {
	return group(enrich(normalize(events, CTX), CTX), CTX);
}

const MIDDLEWARED_CMDLINE = '/usr/bin/python3 /usr/local/bin/middlewared';

describe('knowledge base in the enrich stage', () => {
	test('a renamed asyncio thread resolves to middlewared', () => {
		const [a] = buildAttributions(
			[ev({ process: 'asyncio_loop', command_line: MIDDLEWARED_CMDLINE })],
			WAKE,
			30,
			'tank',
		);
		expect(a!.process_name).toBe('middlewared');
		expect(a!.raw_process_name).toBe('asyncio_loop');
		expect(a!.enrichment_source).toBe('knowledge');
	});

	test('the matched program id is carried as knownCause', () => {
		const [g] = groupsOf([ev({ process: 'asyncio_loop', command_line: MIDDLEWARED_CMDLINE })]);
		expect(g!.knownCause).toBe('truenas-middlewared');
	});

	test('an unrecognised asyncio service is left alone', () => {
		// The negative that matters: a bare thread name must not be claimed.
		const [g] = groupsOf([ev({ process: 'asyncio_loop', command_line: '/usr/bin/python3 /app/myapp.py' })]);
		expect(g!.knownCause).toBeNull();
		expect(g!.process_name).toBe('asyncio_loop');
	});

	test("SpinWatch's own containers are recognised by image, not by the name bun", () => {
		const [core] = groupsOf([
			ev({ process: 'bun', container_id: 'c1', container_image: 'ghcr.io/justo/spinwatch/core:latest' }),
		]);
		expect(core!.knownCause).toBe('spinwatch');
		expect(core!.process_name).toBe('spinwatch');
		const [other] = groupsOf([ev({ process: 'bun', container_id: 'c2', container_image: 'oven/bun:1-alpine' })]);
		expect(other!.knownCause).toBeNull();
		expect(other!.process_name).toBe('bun');
	});

	test('recognition without a displayName annotates but does not rename', () => {
		// nfsd, not smbd: smbd declares a displayName to collapse its per-client
		// children, so it no longer demonstrates the no-rename path.
		const [g] = groupsOf([ev({ process: 'nfsd', command_line: '' })]);
		expect(g!.knownCause).toBe('nfsd');
		expect(g!.process_name).toBe('nfsd');
		expect(g!.enrichmentSource).toBeNull();
	});

	test('nothing recognised leaves knownCause null', () => {
		// Deliberately a program the registry does not claim. `rsync` used to
		// stand in here and stopped being unrecognised the moment it got an
		// entry, so prefer something with no plausible reason to gain one.
		const [g] = groupsOf([ev({ process: 'mystery-daemon', command_line: '/opt/vendor/bin/mystery-daemon --serve' })]);
		expect(g!.knownCause).toBeNull();
	});
});

describe('grouping consequences', () => {
	test('the two faces of one program collapse into a single identity', () => {
		// This is why the KB has to run before grouping: without the rename these
		// would be two separate rows on the timeline for the same daemon.
		const groups = groupsOf([
			ev({ process: 'asyncio_loop', pid: 10, command_line: MIDDLEWARED_CMDLINE }),
			ev({ process: 'middlewared', pid: 11, command_line: MIDDLEWARED_CMDLINE }),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]!.process_name).toBe('middlewared');
		expect(groups[0]!.readCount).toBe(2);
	});

	test('a recognised program stays distinct from an unrecognised one', () => {
		const groups = groupsOf([
			ev({ process: 'asyncio_loop', command_line: MIDDLEWARED_CMDLINE }),
			ev({ process: 'asyncio_loop', command_line: '/usr/bin/python3 /app/myapp.py' }),
		]);
		expect(groups).toHaveLength(2);
		expect(groups.map(g => g.process_name).sort()).toEqual(['asyncio_loop', 'middlewared']);
	});
});

describe('precedence against the existing enrichers', () => {
	test('the knowledge base beats the generic-name heuristic', () => {
		// `python3` is in the generic list, so genericName would have produced
		// "middlewared" from the script path anyway — but via a guess rather than
		// recognition. The KB must win so the result carries a program id.
		const [g] = groupsOf([ev({ process: 'python3', command_line: MIDDLEWARED_CMDLINE })]);
		expect(g!.knownCause).toBe('truenas-middlewared');
		expect(g!.enrichmentSource).toBe('knowledge');
	});

	test('generic-name still applies when nothing is recognised', () => {
		const [g] = groupsOf([ev({ process: 'python', command_line: 'python /app/worker.py --once' })]);
		expect(g!.knownCause).toBeNull();
		expect(g!.process_name).toBe('worker.py');
		expect(g!.enrichmentSource).toBe('generic_name');
	});

	test('container fallback still applies when nothing is recognised', () => {
		const [g] = groupsOf([ev({ process: 'unknown', container_id: 'abc', container_name: 'nextcloud' })]);
		expect(g!.knownCause).toBeNull();
		expect(g!.process_name).toBe('nextcloud');
		expect(g!.enrichmentSource).toBe('container');
	});
});

describe('Samba per-client children', () => {
	// Samba bakes the client address into comm via prctl, so every connecting
	// client would otherwise become its own identity — and one that exactly
	// fills the 15-char comm looks kernel-truncated to the generic-name
	// enricher, which then substitutes a token off the command line.
	const shapes: [label: string, comm: string, cmdline: string][] = [
		['short address passes through untruncated', 'smbd[10.0.0.5]', 'client [10.0.0.5]'],
		['address truncated at the 15-char comm limit', 'smbd[192.168.1.', 'client [192.168.1.50]'],
		['IPv6 client', 'smbd[fd00::1]', 'client [fd00::1]'],
		['parent daemon', 'smbd', '/usr/sbin/smbd --foreground --no-process-group'],
		['cleanup helper', 'smbd-cleanupd', 'cleanupd'],
		['notify helper', 'smbd-notifyd', 'notifyd'],
	];

	for (const [label, comm, cmdline] of shapes) {
		test(`${label} resolves to smbd`, () => {
			const [g] = groupsOf([ev({ process: comm, command_line: cmdline })]);
			expect(g!.knownCause).toBe('samba-smbd');
			expect(g!.process_name).toBe('smbd');
			// The raw comm survives for the detail panel, so nothing is lost.
			expect(g!.rawProcess).toBe(comm);
		});
	}

	test('clients on different addresses collapse into one identity', () => {
		// The whole point: without the displayName these are distinct group keys,
		// and a busy share would mint an identity row per client.
		const groups = groupsOf([
			ev({ process: 'smbd[10.0.0.5]', command_line: 'client [10.0.0.5]' }),
			ev({ process: 'smbd[10.0.0.6]', command_line: 'client [10.0.0.6]' }),
			ev({ process: 'smbd[192.168.1.', command_line: 'client [192.168.1.50]' }),
		]);
		expect(groups.length).toBe(1);
		expect(groups[0]!.process_name).toBe('smbd');
	});
});
