// End-to-end coverage for the cgroup-path anchor (#176).
//
// The field is captured by the probe and was once discarded in `normalize()`, so
// the thing worth proving is not any one function but that it survives the whole
// way: normalize → enrich → group → persistence → backfill. Each hop used to be
// a place it could be dropped silently, with the only symptom a unit-anchored
// entry that never fires.

import { describe, test, expect } from 'bun:test';
import { openMemoryDb, insertWake, registerDisk, type WakeAttribution } from '../../../db';
import { getIdentity, upsertIdentity, forgetIdentityIds, type IdentityFields } from '../../../db/identities';
import type { PipelineContext, RawEvent } from '../pipeline';
import { normalize } from '../stages/normalize';
import { enrich } from '../stages/enrich';
import { group } from '../stages/group';
import { rematchIdentities } from './backfill';

const WAKE = new Date('2026-08-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

// The unit middlewared ships, as read at TS-25.10.5, TS-26.0.0-BETA.2 and TS-27.0.0-RC.1.
const MIDDLEWARED_CGROUP = '/system.slice/middlewared.service';

const CTX: PipelineContext = { wakeAt: WAKE, windowSeconds: 30, pool: 'tank' };

function attribute(events: RawEvent[]): WakeAttribution[] {
	return group(enrich(normalize(events, CTX), CTX), CTX).map(g => ({
		process_name: g.process_name,
		pool: 'tank',
		source: 'disk_read',
		read_count: g.readCount,
		write_count: g.writeCount,
		first_event_at: g.firstUnix,
		last_event_at: g.lastUnix,
		confidence: 'high',
		identity: g.identity,
	}));
}

function ev(p: Partial<RawEvent> = {}): RawEvent {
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
		const [attr] = attribute([ev({ cgroup_path: MIDDLEWARED_CGROUP })]);

		expect(attr!.identity!.knownCause).toBe('truenas-middlewared');
		// displayName settles the identity, so the rename lands too.
		expect(attr!.process_name).toBe('middlewared');
	});

	test('it is recognised through a private cgroup namespace as well', () => {
		// What the probe actually reads on a default Docker deployment. If
		// canonicalisation were skipped, this would miss while the test above
		// passed — and the miss would only ever show up on a real box.
		const [attr] = attribute([ev({ cgroup_path: `/../..${MIDDLEWARED_CGROUP}` })]);

		expect(attr!.identity!.knownCause).toBe('truenas-middlewared');
		expect(attr!.identity!.cgroupPath).toBe(MIDDLEWARED_CGROUP);
	});

	test('an unrelated unit is not claimed', () => {
		const [attr] = attribute([ev({ cgroup_path: '/system.slice/postgresql.service' })]);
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
		attribute([ev({ process, command_line: commandLine, cgroup_path: '/system.slice/middlewared.service' })])[0];

	test('software middlewared spawns keeps its own identity', () => {
		expect(inTree('rsync', 'rsync -a /mnt/tank/a /mnt/tank/b')!.identity!.knownCause).toBe('rsync');
		expect(inTree('rclone', 'rclone sync /mnt/tank remote:')!.identity!.knownCause).toBe('rclone');
		expect(inTree('restic', 'restic backup .')!.identity!.knownCause).toBe('restic');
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
		const attributions = attribute([
			ev({ process: 'ffmpeg', pid: 200, cgroup_path: '/system.slice/middlewared.service' }),
			ev({ process: 'ffmpeg', pid: 201, cgroup_path: '/system.slice/jellyfin.service' }),
		]);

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

		const attributions = attribute([ev({ cgroup_path: `/..${MIDDLEWARED_CGROUP}` })]);
		insertWake(db, { device: 'sda', woken_at: WAKE_UNIX, attributions });

		const row = db.prepare('SELECT identity_id FROM wake_attributions ORDER BY id LIMIT 1').get() as
			| { identity_id: number }
			| undefined;
		const identity = getIdentity(db, row!.identity_id);

		expect(identity!.cgroup_path).toBe(MIDDLEWARED_CGROUP);
		expect(identity!.known_cause).toBe('truenas-middlewared');
	});

	test('two units never collapse into one identity, so each keeps its own verdict', () => {
		// Alike in every other captured field — the shape of a forked worker, which
		// is the population the anchor exists for.
		const db = openMemoryDb();

		const underMiddlewared = upsertIdentity(db, fields({ cgroupPath: MIDDLEWARED_CGROUP }), 1000);
		const underOtherUnit = upsertIdentity(db, fields({ cgroupPath: '/system.slice/otherapp.service' }), 1000);

		expect(underOtherUnit).not.toBe(underMiddlewared);
		expect(getIdentity(db, underMiddlewared)!.cgroup_path).toBe(MIDDLEWARED_CGROUP);
		expect(getIdentity(db, underOtherUnit)!.cgroup_path).toBe('/system.slice/otherapp.service');
	});

	test('an upgrade forks the row rather than filling it in place — the accepted cost', () => {
		// Deliberate: the alternative keeps the row but makes two units share one
		// verdict for good, and a wrong attribution outlives a one-time re-key.
		const db = openMemoryDb();

		const before = upsertIdentity(db, fields({ cgroupPath: '' }), 1000);

		// Models the restart that accompanies the upgrade — on a cache hit
		// upsertIdentity does no SQL at all.
		forgetIdentityIds(db);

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

	test('a row with no cgroup path is left unrecognised, not mislabelled', () => {
		// A probe that reports no cgroup path leaves '' behind. The backfill has
		// nothing to anchor on and must not guess.
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields({ cgroupPath: '' }), 1000);
		db.prepare('UPDATE attribution_identities SET kb_fingerprint = NULL, known_cause = NULL WHERE id = ?').run(id);

		rematchIdentities(db, { trigger: 'boot', now: 2000 });

		expect(getIdentity(db, id)!.known_cause).toBeNull();
	});
});
