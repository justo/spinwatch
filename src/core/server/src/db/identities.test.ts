import { describe, test, expect } from 'bun:test';
import { openMemoryDb, insertWake, flushIoSessions, registerDisk, type IoSession } from './index';
import {
	upsertIdentity,
	identityHash,
	getIdentity,
	countIdentities,
	forgetIdentityIds,
	type IdentityFields,
} from './identities';

function fields(p: Partial<IdentityFields> = {}): IdentityFields {
	return {
		rawProcess: 'asyncio_loop',
		commandLine: '/usr/bin/python3 /usr/local/bin/middlewared',
		parentProcess: 'init',
		containerId: '',
		containerName: '',
		containerImage: '',
		composeProject: '',
		composeService: '',
		cgroupPath: '',
		runtime: '',
		userId: 0,
		process: 'middlewared',
		knownCause: 'truenas-middlewared',
		kbFingerprint: 'fp1',
		...p,
	};
}

describe('identityHash', () => {
	test('is stable for the same captured facts', () => {
		expect(identityHash(fields())).toBe(identityHash(fields()));
	});

	test('ignores the derived fields', () => {
		// process, knownCause and kbFingerprint are all derived from
		// the captured facts — folding them in would fork a new identity every
		// time enricher or KB logic changed.
		const a = identityHash(fields());
		const b = identityHash(fields({ process: 'other', knownCause: null, kbFingerprint: 'fp2' }));
		expect(a).toBe(b);
	});

	test('separates identities by each captured field', () => {
		const base = identityHash(fields());
		expect(identityHash(fields({ rawProcess: 'other' }))).not.toBe(base);
		expect(identityHash(fields({ commandLine: 'other' }))).not.toBe(base);
		expect(identityHash(fields({ parentProcess: 'other' }))).not.toBe(base);
		expect(identityHash(fields({ containerId: 'other' }))).not.toBe(base);
		expect(identityHash(fields({ containerName: 'other' }))).not.toBe(base);
		expect(identityHash(fields({ runtime: 'docker' }))).not.toBe(base);
		expect(identityHash(fields({ userId: 1000 }))).not.toBe(base);
	});

	test('arguments never split a program', () => {
		const run = (commandLine: string) => identityHash(fields({ rawProcess: 'foobar', process: 'foobar', commandLine }));
		expect(run('/usr/local/bin/foobar /mnt/tank/churn/f0')).toBe(run('/usr/local/bin/foobar /mnt/tank/churn/f1'));
		// An exec's own binary load is seen before its argv.
		expect(run('')).toBe(run('/usr/local/bin/foobar /mnt/tank/churn/f0'));
	});

	test('the script an interpreter runs separates programs, its arguments do not', () => {
		const py = (rawProcess: string, commandLine: string) => identityHash(fields({ rawProcess, commandLine }));
		expect(py('python3', 'python3 /opt/a.py --in x')).toBe(py('python3', 'python3 /opt/a.py --in y'));
		expect(py('python3', 'python3 /opt/a.py')).not.toBe(py('python3', 'python3 /opt/b.py'));
		expect(py('python3', 'python3 -m mod.a x')).not.toBe(py('python3', 'python3 -m mod.b x'));
		expect(py('sh', 'sh -c i=0; while true')).not.toBe(py('sh', 'sh -c tar cf /mnt/tank/x'));
		expect(py('sh', 'sh /opt/job.sh /mnt/tank/a')).toBe(py('sh', 'sh /opt/job.sh /mnt/tank/b'));
		// A thread renamed by its program is still the script its interpreter runs.
		expect(py('asyncio_loop', '/usr/bin/python3 /usr/local/bin/middlewared')).not.toBe(
			py('asyncio_loop', '/usr/bin/python3 /app/myapp.py'),
		);
	});

	test('the full name behind a clipped comm separates programs, as the enricher names them', () => {
		const clipped = (commandLine: string) =>
			identityHash(fields({ rawProcess: 'my-long-daemon-', process: 'my-long-daemon-', commandLine }));
		expect(clipped('/opt/my-long-daemon-a --x')).not.toBe(clipped('/opt/my-long-daemon-b --x'));
		expect(clipped('/opt/my-long-daemon-a --x')).toBe(clipped('/opt/my-long-daemon-a --y'));
	});

	test('a #! script is one identity with or without its command line', () => {
		const script = (rawProcess: string, commandLine: string) =>
			identityHash(fields({ rawProcess, process: rawProcess, commandLine }));
		expect(script('job.sh', '/bin/sh /opt/job.sh /mnt/tank/a')).toBe(script('job.sh', ''));
		expect(script('job.sh', '/bin/sh /opt/job.sh /mnt/tank/a')).toBe(
			script('job.sh', '/bin/sh /opt/job.sh /mnt/tank/b'),
		);
		expect(script('a-very-long-job', '/bin/sh /opt/a-very-long-job-name.sh x')).toBe(script('a-very-long-job', ''));
	});

	test('uid 0 is distinguished from an unreadable uid', () => {
		expect(identityHash(fields({ userId: 0 }))).not.toBe(identityHash(fields({ userId: null })));
	});

	test('field boundaries cannot be forged', () => {
		// Naive concatenation would make these two collide.
		const a = identityHash(fields({ rawProcess: 'a', commandLine: 'b' }));
		const b = identityHash(fields({ rawProcess: 'ab', commandLine: '' }));
		expect(a).not.toBe(b);
	});
});

describe('upsertIdentity', () => {
	test('inserts once and returns the same id thereafter', () => {
		const db = openMemoryDb();
		const first = upsertIdentity(db, fields(), 1000);
		const second = upsertIdentity(db, fields(), 2000);
		expect(second).toBe(first);
		expect(countIdentities(db)).toBe(1);
	});

	test('stores the captured facts', () => {
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields(), 1000);
		const row = getIdentity(db, id)!;
		expect(row.raw_process).toBe('asyncio_loop');
		expect(row.process).toBe('middlewared');
		expect(row.command_line).toBe('/usr/bin/python3 /usr/local/bin/middlewared');
		expect(row.known_cause).toBe('truenas-middlewared');
		expect(row.kb_fingerprint).toBe('fp1');
		expect(row.user_id).toBe(0);
	});

	test('distinct facts produce distinct rows', () => {
		const db = openMemoryDb();
		upsertIdentity(db, fields(), 1000);
		upsertIdentity(db, fields({ commandLine: '/usr/bin/python3 /app/other.py' }), 1000);
		expect(countIdentities(db)).toBe(2);
	});

	test('refreshes derived columns when the cache misses', () => {
		// Simulates a restart after a KB change: the identity already exists, and
		// the new verdict should land without waiting for a backfill.
		const db = openMemoryDb();
		const id = upsertIdentity(db, fields({ knownCause: null, kbFingerprint: 'old' }), 1000);
		forgetIdentityIds(db);
		upsertIdentity(db, fields({ knownCause: 'truenas-middlewared', kbFingerprint: 'new' }), 2000);

		const row = getIdentity(db, id)!;
		expect(row.known_cause).toBe('truenas-middlewared');
		expect(row.kb_fingerprint).toBe('new');
		expect(row.last_seen).toBe(2000);
		expect(countIdentities(db)).toBe(1);
	});

	test('argument variants share one row, which keeps the first command line it saw', () => {
		const db = openMemoryDb();
		const churn = (commandLine: string) =>
			fields({ rawProcess: 'foobar', process: 'foobar', commandLine, knownCause: null });
		const id = upsertIdentity(db, churn(''), 1000);
		expect(upsertIdentity(db, churn('/usr/local/bin/foobar /mnt/tank/churn/f0'), 1001)).toBe(id);
		expect(upsertIdentity(db, churn('/usr/local/bin/foobar /mnt/tank/churn/f1'), 1002)).toBe(id);
		expect(countIdentities(db)).toBe(1);
		expect(getIdentity(db, id)!.command_line).toBe('/usr/local/bin/foobar /mnt/tank/churn/f0');

		forgetIdentityIds(db);
		db.run("UPDATE attribution_identities SET command_line = '' WHERE id = ?", [id]);
		expect(upsertIdentity(db, churn('/usr/local/bin/foobar /mnt/tank/churn/f2'), 1003)).toBe(id);
		expect(getIdentity(db, id)!.command_line).toBe('/usr/local/bin/foobar /mnt/tank/churn/f2');
	});

	test('a hit that brings a container image and verdict the row lacked fills them in once', () => {
		const db = openMemoryDb();
		const ctr = (containerImage: string, knownCause: string | null) =>
			fields({ rawProcess: 'bun', process: 'bun', commandLine: '', containerId: 'c1', containerImage, knownCause });
		const id = upsertIdentity(db, ctr('', null), 1000);
		expect(upsertIdentity(db, ctr('ghcr.io/justo/spinwatch/core:latest', 'spinwatch'), 1001)).toBe(id);
		expect(getIdentity(db, id)).toMatchObject({
			container_image: 'ghcr.io/justo/spinwatch/core:latest',
			known_cause: 'spinwatch',
			last_seen: 1001,
		});
		// Already filled: a later sighting without them costs no SQL and blanks nothing.
		upsertIdentity(db, ctr('', null), 1002);
		expect(getIdentity(db, id)).toMatchObject({ known_cause: 'spinwatch', last_seen: 1001 });
	});

	test('a hit missing a fact the row holds never blanks it', () => {
		const db = openMemoryDb();
		const image = 'ghcr.io/justo/spinwatch/core:latest';
		const ctr = (commandLine: string, containerImage: string, knownCause: string | null) =>
			fields({ rawProcess: 'bun', process: 'bun', commandLine, containerId: 'c1', containerImage, knownCause });
		const id = upsertIdentity(db, ctr('', image, 'spinwatch'), 1000);
		// Brings a command line but its image lookup missed: not allowed to refresh.
		upsertIdentity(db, ctr('bun run server', '', null), 1001);
		expect(getIdentity(db, id)).toMatchObject({ container_image: image, known_cause: 'spinwatch' });
		// A complete sighting fills the command line in.
		upsertIdentity(db, ctr('bun run server', image, 'spinwatch'), 1002);
		expect(getIdentity(db, id)).toMatchObject({
			command_line: 'bun run server',
			container_image: image,
			known_cause: 'spinwatch',
		});
	});

	test('the memo avoids SQL entirely on a hit', () => {
		const db = openMemoryDb();
		upsertIdentity(db, fields(), 1000);
		// Deleting the row behind the cache's back: a cache hit must not notice.
		db.exec('DELETE FROM attribution_identities');
		expect(countIdentities(db)).toBe(0);
		expect(upsertIdentity(db, fields(), 3000)).toBeGreaterThan(0);
		expect(countIdentities(db)).toBe(0);
	});
});

describe('persistence wiring', () => {
	test('a wake attribution resolves to an identity row', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S1' });
		const { wakeEventId } = insertWake(db, {
			pool: 'tank',
			woken_at: 5000,
			disks: [{ device: '/dev/sda' }],
			attributions: [
				{
					source: 'disk_read',
					process_name: 'middlewared',
					pool: 'tank',
					read_count: 3,
					write_count: 0,
					first_event_at: 4990,
					last_event_at: 4999,
					confidence: 'high',
					identity: fields(),
				},
			],
		});

		const row = db.prepare('SELECT identity_id FROM wake_attributions WHERE wake_event_id = ?').get(wakeEventId) as {
			identity_id: number;
		};
		expect(row.identity_id).toBeGreaterThan(0);
		expect(getIdentity(db, row.identity_id)!.known_cause).toBe('truenas-middlewared');
	});

	test('a non-file cause stays identity-less', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S1' });
		const { wakeEventId } = insertWake(db, {
			pool: 'tank',
			woken_at: 5000,
			disks: [{ device: '/dev/sda' }],
			attributions: [
				{
					process_name: 'scrub',
					source: 'zfs',
					pool: 'tank',
					read_count: 0,
					write_count: 0,
					first_event_at: 4990,
					last_event_at: 4999,
					confidence: 'high',
				},
			],
		});

		const row = db.prepare('SELECT identity_id FROM wake_attributions WHERE wake_event_id = ?').get(wakeEventId) as {
			identity_id: number | null;
		};
		expect(row.identity_id).toBeNull();
		expect(countIdentities(db)).toBe(0);
	});

	test('io sessions sharing an identity reference one row', () => {
		const db = openMemoryDb();
		const session = (pool: string): IoSession => ({
			capture_kind: 'ebpf_activity',
			id: null,
			process_name: 'middlewared',
			container_id: '',
			container_name: '',
			pool,
			dataset: `${pool}/data`,
			started_at: 100,
			ended_at: 200,
			read_count: 5,
			write_count: 0,
			sample_count: 1,
			active_seconds: 100,
			open: false,
			identity: fields(),
		});

		flushIoSessions(db, [session('tank'), session('pool2')]);
		expect(countIdentities(db)).toBe(1);

		const rows = db.prepare('SELECT identity_id FROM io_sessions').all() as { identity_id: number }[];
		expect(rows).toHaveLength(2);
		expect(rows[0]!.identity_id).toBe(rows[1]!.identity_id);
	});
});
