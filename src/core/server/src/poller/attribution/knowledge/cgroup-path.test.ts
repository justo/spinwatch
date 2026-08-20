// End-to-end coverage for the cgroup-path anchor (#176).
//
// The field is captured by the probe and was discarded in `normalize()`, so the
// thing worth proving is not any one function but that it survives the whole
// way: normalize → enrich → group → persistence → backfill. Each hop used to be
// a place it could be dropped silently, with the only symptom a unit-anchored
// entry that never fires.

import { describe, test, expect } from 'bun:test';
import { openMemoryDb, insertWake, registerDisk } from '../../../db';
import { getIdentity, upsertIdentity, _resetIdentityCache, type IdentityFields } from '../../../db/identities';
import { buildAttributions } from '../index';
import { rematchIdentities } from './backfill';
import type { ProbeEvent } from '../../probe-client';

const WAKE = new Date('2026-08-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

// The unit middlewared ships, as read at TS-25.10.5 and TS-26.0.0-BETA.2.
const MIDDLEWARED_CGROUP = '/system.slice/middlewared.service';

function ev(p: Partial<ProbeEvent> = {}): ProbeEvent {
	return {
		process: 'asyncio_loop',
		pid: 100,
		path: '/mnt/tank/x',
		op: 'read',
		at: WAKE.toISOString(),
		...p,
	};
}

function fields(p: Partial<IdentityFields> = {}): IdentityFields {
	return {
		rawProcess: 'asyncio_loop',
		commandLine: '',
		parentProcess: 'init',
		containerId: '',
		containerName: '',
		containerImage: '',
		composeProject: '',
		composeService: '',
		cgroupPath: '',
		runtime: '',
		userId: 0,
		process: 'asyncio_loop',
		samplePath: '/mnt/tank/x',
		knownCause: null,
		kbFingerprint: '',
		...p,
	};
}

describe('the cgroup path reaches the knowledge base', () => {
	test('a bare worker is recognised by its unit alone', () => {
		// No usable argv and no lineage — the shape neither 25.x signature can
		// reach. Before #176 this was simply unattributable.
		const [attr] = buildAttributions([ev({ cgroup_path: MIDDLEWARED_CGROUP })], WAKE, 30, 'tank');

		expect(attr!.identity!.knownCause).toBe('truenas-middlewared');
		// displayName settles the identity, so the rename lands too.
		expect(attr!.process_name).toBe('middlewared');
	});

	test('it is recognised through a private cgroup namespace as well', () => {
		// What the probe actually reads on a default Docker deployment. If
		// canonicalisation were skipped, this would miss while the test above
		// passed — and the miss would only ever show up on a real box.
		const [attr] = buildAttributions([ev({ cgroup_path: `/../..${MIDDLEWARED_CGROUP}` })], WAKE, 30, 'tank');

		expect(attr!.identity!.knownCause).toBe('truenas-middlewared');
		expect(attr!.identity!.cgroupPath).toBe(MIDDLEWARED_CGROUP);
	});

	test('an unrelated unit is not claimed', () => {
		const [attr] = buildAttributions([ev({ cgroup_path: '/system.slice/postgresql.service' })], WAKE, 30, 'tank');
		expect(attr!.identity!.knownCause).toBeNull();
	});
});

// A cgroup identifies a process *tree*, not a program. Everything a daemon
// spawns inherits its cgroup, and for middlewared that includes real other
// software — rsync and cloud-sync tasks, zettarepl. A unit anchor that did not
// say which comms it accepts would claim all of them, and the mis-claim would be
// settled by the specificity tie-break, which falls through to alphabetical
// program id. These lock the boundary in place.
describe('a cgroup claims a tree, not a program', () => {
	const inTree = (process: string, commandLine = '') =>
		buildAttributions(
			[ev({ process, command_line: commandLine, cgroup_path: '/system.slice/middlewared.service' })],
			WAKE,
			30,
			'tank',
		)[0];

	test('software middlewared spawns keeps its own identity', () => {
		expect(inTree('rsync', 'rsync -a /mnt/tank/a /mnt/tank/b')!.identity!.knownCause).toBe('rsync');
		expect(inTree('rclone', 'rclone sync /mnt/tank remote:')!.identity!.knownCause).toBe('rclone');
		expect(inTree('restic', 'restic backup /mnt/tank')!.identity!.knownCause).toBe('restic');
	});

	test('a program with no entry is left unrecognised rather than absorbed', () => {
		// zettarepl is the pointed case: middleware's replication engine, spawned
		// into middlewared's cgroup, and with a bare anchor it lost to middlewared
		// only because "truenas-middlewared" sorts first. ffmpeg stands in for
		// anything a user's own task might run.
		expect(inTree('zettarepl')!.identity!.knownCause).toBeNull();
		expect(inTree('ffmpeg')!.identity!.knownCause).toBeNull();
	});

	test('but the unit is still captured, so the panel can name the launcher', () => {
		// Not recognising it is not the same as knowing nothing about it — this is
		// what the identity panel's `unit` field renders.
		const attr = inTree('ffmpeg')!;
		expect(attr.identity!.knownCause).toBeNull();
		expect(attr.identity!.cgroupPath).toBe('/system.slice/middlewared.service');
	});

	test('two units in one window stay separate groups, each naming its own launcher', () => {
		// Grouping keys on cgroupPath because persistence hashes it. Without that,
		// these two ffmpegs collapse into one group carrying whichever cgroup
		// arrived first — so the panel would confidently name the wrong launcher
		// for precisely the case the unit anchor was added to distinguish.
		const attributions = buildAttributions(
			[
				ev({ process: 'ffmpeg', pid: 200, cgroup_path: '/system.slice/middlewared.service' }),
				ev({ process: 'ffmpeg', pid: 201, cgroup_path: '/system.slice/jellyfin.service' }),
			],
			WAKE,
			30,
			'tank',
		);

		const units = attributions.map(a => a.identity!.cgroupPath).sort();
		expect(units).toEqual(['/system.slice/jellyfin.service', '/system.slice/middlewared.service']);
	});

	test('the verdict does not rest on program-id ordering', () => {
		// The guard is the comm list on the signature, not luck in the tie-break.
		// A program whose id sorts *after* truenas-middlewared must still win, and
		// the two must never both be candidates for the same input.
		const attr = inTree('zettarepl');
		expect(attr!.identity!.knownCause).not.toBe('truenas-middlewared');
	});
});

describe('persistence', () => {
	test('the canonical path is stored on the identity row', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: 'sda', serial: 'SERIAL123', model: 'MODEL', pool: 'tank' });

		const attributions = buildAttributions([ev({ cgroup_path: `/..${MIDDLEWARED_CGROUP}` })], WAKE, 30, 'tank');
		insertWake(db, { device: 'sda', woken_at: WAKE_UNIX, attributions });

		const row = db.prepare('SELECT identity_id FROM wake_attributions ORDER BY id LIMIT 1').get() as
			| { identity_id: number }
			| undefined;
		const identity = getIdentity(db, row!.identity_id);

		expect(identity!.cgroup_path).toBe(MIDDLEWARED_CGROUP);
		expect(identity!.known_cause).toBe('truenas-middlewared');
	});

	test('two units never collapse into one identity, so each keeps its own verdict', () => {
		// The reason cgroupPath is hashed. These two are alike in every other
		// captured field — same comm, no argv, same parent — which is exactly the
		// shape of a forked worker, the population the unit anchor exists to tell
		// apart. Sharing one row would mean sharing one `known_cause`, and the
		// first sighting after a restart would decide which of them it described.
		const db = openMemoryDb();

		const underMiddlewared = upsertIdentity(db, fields({ cgroupPath: MIDDLEWARED_CGROUP }), 1000);
		const underOtherUnit = upsertIdentity(db, fields({ cgroupPath: '/system.slice/otherapp.service' }), 1000);

		expect(underOtherUnit).not.toBe(underMiddlewared);
		expect(getIdentity(db, underMiddlewared)!.cgroup_path).toBe(MIDDLEWARED_CGROUP);
		expect(getIdentity(db, underOtherUnit)!.cgroup_path).toBe('/system.slice/otherapp.service');
	});

	test('an upgrade forks the row rather than filling it in place — the accepted cost', () => {
		// The pre-#176 state: a row written by a build that discarded the field.
		// Because the field is hashed, the same process seen again is a different
		// identity, so activity totals split across the upgrade seam.
		//
		// That is deliberate, not an oversight. The alternative — leaving the
		// field out of the hash to keep the row — makes two units share one
		// verdict for good, and a wrong attribution outlives a one-time re-key.
		const db = openMemoryDb();

		const before = upsertIdentity(db, fields({ cgroupPath: '' }), 1000);

		// Dropping the memo models the restart that necessarily accompanies the
		// upgrade: on a cache hit upsertIdentity does no SQL at all.
		_resetIdentityCache(db);

		const after = upsertIdentity(db, fields({ cgroupPath: MIDDLEWARED_CGROUP }), 2000);

		expect(after).not.toBe(before);
		expect(getIdentity(db, before)!.cgroup_path).toBe('');
		expect(getIdentity(db, after)!.cgroup_path).toBe(MIDDLEWARED_CGROUP);
	});
});

describe('backfill', () => {
	test('re-matches a stored identity on its cgroup path', () => {
		const db = openMemoryDb();
		// An identity whose only recognisable fact is the unit: comm is the bare
		// renamed thread name, argv is empty, parent is init.
		const id = upsertIdentity(db, fields({ cgroupPath: MIDDLEWARED_CGROUP }), 1000);
		db.prepare('UPDATE attribution_identities SET kb_fingerprint = NULL, known_cause = NULL WHERE id = ?').run(id);

		const result = rematchIdentities(db, { trigger: 'boot', now: 2000 });

		expect(result.evaluated).toBe(1);
		expect(result.changed).toBe(1);
		expect(getIdentity(db, id)!.known_cause).toBe('truenas-middlewared');
	});

	test('a row migrated before the column existed is left unrecognised, not mislabelled', () => {
		// Documents the known limit: pre-migration rows hold '' until the identity
		// is seen live again. The backfill must not guess.
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields({ cgroupPath: '' }), 1000);
		db.prepare('UPDATE attribution_identities SET kb_fingerprint = NULL, known_cause = NULL WHERE id = ?').run(id);

		rematchIdentities(db, { trigger: 'boot', now: 2000 });

		expect(getIdentity(db, id)!.known_cause).toBeNull();
	});
});
