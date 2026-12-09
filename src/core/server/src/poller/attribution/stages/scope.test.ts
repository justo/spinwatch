import { describe, expect, test } from 'bun:test';
import { buildAttributions } from '../index';
import type { ProbeEvent } from '../../probe-client';

const WAKE_UNIX = 1_700_000_000;
const WAKE = new Date(WAKE_UNIX * 1000);

// mountpoint → dataset, as the probe reports it.
const MOUNTS = {
	'/mnt/tank/shared': 'tank/shared',
	'/var/log': 'freenas-boot/ROOT/25.10.6/var/log',
	'/mnt/pool2/apps': 'pool2/apps',
};

function ev(path: string, process: string, atOffset: number): ProbeEvent {
	return {
		process,
		pid: 1,
		path,
		op: 'write',
		at: new Date((WAKE_UNIX + atOffset) * 1000).toISOString(),
	} as ProbeEvent;
}

describe('pool scoping', () => {
	test('an event on another pool is not a cause of this pool’s wake', () => {
		const attrs = buildAttributions(
			[ev('/var/log/spinwatch.log', 'bun', -25), ev('/mnt/tank/shared/f.dat', 'smbd', -3)],
			WAKE,
			30,
			'tank',
			{ mountTable: MOUNTS },
		);

		expect(attrs.map(a => a.process_name)).toEqual(['smbd']);
		expect(attrs[0]!.dataset).toBe('tank/shared');
		expect(attrs[0]!.is_primary).toBe(true);
	});

	test('a third pool is dropped too, not merely outranked', () => {
		const attrs = buildAttributions([ev('/mnt/pool2/apps/db', 'postgres', -1)], WAKE, 30, 'tank', {
			mountTable: MOUNTS,
		});
		expect(attrs).toEqual([]);
	});

	test('a path outside every ZFS mount cannot have woken a ZFS pool', () => {
		const attrs = buildAttributions([ev('/tmp/scratch', 'dockerd', -2)], WAKE, 30, 'tank', { mountTable: MOUNTS });
		expect(attrs).toEqual([]);
	});

	test('without a mount table nothing is filtered — every path is unresolved', () => {
		const attrs = buildAttributions([ev('/var/log/spinwatch.log', 'bun', -2)], WAKE, 30, 'tank');
		expect(attrs.map(a => a.process_name)).toEqual(['bun']);
	});

	test('a pool-less drive has nothing to scope against', () => {
		const attrs = buildAttributions([ev('/var/log/spinwatch.log', 'bun', -2)], WAKE, 30, null, {
			mountTable: MOUNTS,
		});
		expect(attrs.map(a => a.process_name)).toEqual(['bun']);
	});

	// group() keeps the first dataset it sees per identity, so scoping has to
	// happen at the event level or one identity's cross-pool traffic survives
	// wearing whichever dataset arrived first.
	test('one identity touching two pools keeps only the events on this pool', () => {
		const attrs = buildAttributions(
			[ev('/var/log/spinwatch.log', 'bun', -20), ev('/mnt/tank/shared/db', 'bun', -2)],
			WAKE,
			30,
			'tank',
			{ mountTable: MOUNTS },
		);

		expect(attrs).toHaveLength(1);
		expect(attrs[0]!.dataset).toBe('tank/shared');
		expect(attrs[0]!.first_event_at).toBe(WAKE_UNIX - 2);
		expect(attrs[0]!.write_seconds).toBe(1);
	});
});
