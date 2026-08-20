import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { openMemoryDb, insertWake, flushIoSessions, registerDisk, type IoSession } from './index';
import {
	upsertIdentity,
	identityHash,
	getIdentity,
	countIdentities,
	_resetIdentityCache,
	type IdentityFields,
} from './identities';
import { runMigrations, migrations } from './migrations';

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
		samplePath: '/mnt/tank/x',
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
		// process, samplePath, knownCause and kbFingerprint are all derived from
		// the captured facts — folding them in would fork a new identity every
		// time enricher or KB logic changed.
		const a = identityHash(fields());
		const b = identityHash(fields({ process: 'other', samplePath: '/y', knownCause: null, kbFingerprint: 'fp2' }));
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
		_resetIdentityCache(db);
		upsertIdentity(db, fields({ knownCause: 'truenas-middlewared', kbFingerprint: 'new' }), 2000);

		const row = getIdentity(db, id)!;
		expect(row.known_cause).toBe('truenas-middlewared');
		expect(row.kb_fingerprint).toBe('new');
		expect(row.last_seen).toBe(2000);
		expect(countIdentities(db)).toBe(1);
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

describe('attribution-identities migration', () => {
	// Builds a DB at the migration just before this one, seeds legacy rows, then
	// applies it — the real upgrade path for an existing install.
	//
	// Looked up by name rather than by a hardcoded id: migration numbers shift
	// whenever another branch lands one first, and that should not break a test
	// about the backfill's behaviour.
	const IDENTITY_MIGRATION = migrations.find(m => m.name.startsWith('attribution identities'))!;

	function legacyDb(): Database {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(
			db,
			migrations.filter(m => m.id < IDENTITY_MIGRATION.id),
		);
		return db;
	}

	function applyFifteen(db: Database) {
		runMigrations(db, [IDENTITY_MIGRATION]);
	}

	// The tests that then exercise the *live* write path need the columns every
	// later migration added to the table, or they assert against a schema no
	// running install has. Everything from the identity migration onward, so a
	// future column arrives here without another edit.
	function applyRest(db: Database) {
		runMigrations(
			db,
			migrations.filter(m => m.id > IDENTITY_MIGRATION.id),
		);
	}

	test('maps existing rows onto identities and dedupes across tables', () => {
		const db = legacyDb();
		db.exec("INSERT INTO wake_events (woken_at, pool) VALUES (100, 'tank')");
		db.exec(`
      INSERT INTO wake_attributions
        (wake_event_id, process_name, pool, write_count,
         confidence, read_count, first_event_at, last_event_at, raw_process_name)
      VALUES
        (1, 'middlewared', 'tank', 0, 'high', 3, 100, 100, 'asyncio_loop'),
        (1, 'middlewared', 'tank', 0, 'high', 1, 100, 100, 'asyncio_loop'),
        (1, 'smbd',        'tank', 2, 'high', 0, 100, 100, 'smbd')
    `);
		db.exec(`
      INSERT INTO io_sessions
        (process_name, pool, dataset, started_at, ended_at, read_count, write_count,
         sample_count, active_seconds, open)
      VALUES ('smbd', 'tank', 'tank/media', 100, 200, 4, 0, 1, 100, 0)
    `);

		applyFifteen(db);

		// asyncio_loop and smbd — the two distinct raw identities. The duplicate
		// middlewared rows collapse, and io_sessions' smbd shares the wake row's.
		expect(countIdentities(db)).toBe(2);

		const attrs = db.prepare('SELECT process_name, identity_id FROM wake_attributions ORDER BY id').all() as {
			process_name: string;
			identity_id: number;
		}[];
		expect(attrs[0]!.identity_id).toBe(attrs[1]!.identity_id);
		expect(attrs[2]!.identity_id).not.toBe(attrs[0]!.identity_id);

		const sessions = db.prepare('SELECT identity_id FROM io_sessions').all() as { identity_id: number }[];
		expect(sessions[0]!.identity_id).toBe(attrs[2]!.identity_id);
	});

	test('legacy identities carry no command line and no verdict', () => {
		// The honest limitation: command_line was never persisted before this
		// migration, so cmdline-anchored signatures cannot recognise history.
		const db = legacyDb();
		db.exec("INSERT INTO wake_events (woken_at, pool) VALUES (100, 'tank')");
		db.exec(`
      INSERT INTO wake_attributions
        (wake_event_id, process_name, pool, write_count,
         confidence, read_count, first_event_at, last_event_at, raw_process_name)
      VALUES (1, 'middlewared', 'tank', 0, 'high', 3, 100, 100, 'asyncio_loop')
    `);

		applyFifteen(db);

		const row = db.prepare('SELECT * FROM attribution_identities').get() as {
			command_line: string;
			known_cause: string | null;
			kb_fingerprint: string | null;
			raw_process: string;
			process: string;
		};
		expect(row.raw_process).toBe('asyncio_loop');
		expect(row.process).toBe('middlewared');
		expect(row.command_line).toBe('');
		expect(row.known_cause).toBeNull();
		// Never evaluated — so the first backfill will pick it up.
		expect(row.kb_fingerprint).toBeNull();
	});

	test('is a no-op on an empty database', () => {
		const db = legacyDb();
		applyFifteen(db);
		expect(countIdentities(db)).toBe(0);
	});

	test('the live path reuses a migrated identity rather than forking one', () => {
		// A legacy row and a fresh capture of the same process, with no command
		// line, must land on the same identity.
		const db = legacyDb();
		db.exec("INSERT INTO wake_events (woken_at, pool) VALUES (100, 'tank')");
		db.exec(`
      INSERT INTO wake_attributions
        (wake_event_id, process_name, pool, write_count,
         confidence, read_count, first_event_at, last_event_at, raw_process_name)
      VALUES (1, 'smbd', 'tank', 2, 'high', 0, 100, 100, 'smbd')
    `);
		applyFifteen(db);
		applyRest(db);
		const before = countIdentities(db);

		upsertIdentity(
			db,
			fields({
				rawProcess: 'smbd',
				process: 'smbd',
				commandLine: '',
				parentProcess: '',
				userId: null,
				knownCause: 'samba-smbd',
			}),
			500,
		);
		expect(countIdentities(db)).toBe(before);
	});
});
