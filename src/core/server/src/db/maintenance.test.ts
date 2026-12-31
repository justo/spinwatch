import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flushIoSessions, openDb, raiseAlert, registerDisk, type IoSession } from '.';
import { getIdentity, upsertIdentity, type IdentityFields } from './identities';
import {
	InvalidBackupError,
	backupDatabase,
	exportTo,
	importDatabase,
	inspectBackupFile,
	looksLikeSqlite,
	maxKnownMigrationId,
	resetDatabase,
	snapshotTo,
} from './maintenance';
import { getPlatformCredential, savePlatformCredential } from './queries/platformCredential';
import { insertAdminAccount, getAdminAccount } from './queries/adminAccount';
import { getRemedyManaged, recordRemedyManaged } from './queries/remedyManaged';
import { getRemedyWriteKey, saveRemedyWriteKey } from './queries/remedyWriteKey';
import { createApiKey, deleteApiKey, verifyApiKey } from './queries/apiKeys';
import { sessionStore } from './queries/sessions';

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'spinwatch-maint-'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

// A file-backed database — the backup paths are no-ops for :memory:, so these
// tests need a real file on disk.
function openAt(name = 'spinwatch.db'): Database {
	return openDb(join(dir, name));
}

for (const action of ['restart', 'restore']) {
	test(`${action} clears retired alerts and keeps sleep alerts active`, () => {
		const old = openAt('old.db');
		for (const rule of ['drive_vanished', 'pool_health', 'topology_change', 'pool_stopped_sleeping']) {
			raiseAlert(old, { rule, key: `${rule}:tank`, severity: 'warn', title: rule });
		}
		old.close();

		const db = action === 'restart' ? openAt('old.db') : openAt();
		try {
			if (action === 'restore') importDatabase(db, join(dir, 'old.db'));
			expect(db.query('SELECT rule FROM alerts WHERE cleared_at IS NULL').all()).toEqual([
				{ rule: 'pool_stopped_sleeping' },
			]);
			expect(db.query('SELECT COUNT(*) AS n FROM alerts WHERE cleared_at IS NOT NULL').get()).toEqual({ n: 3 });
		} finally {
			db.close();
		}
	});
}

describe('snapshotTo', () => {
	test('writes a readable SQLite image of the live database', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });

		const out = join(dir, 'snap.db');
		const bytes = snapshotTo(db, out);
		expect(bytes).toBeGreaterThan(0);

		const copy = new Database(out, { readonly: true });
		const serials = (copy.prepare('SELECT serial FROM disks').all() as { serial: string }[]).map(r => r.serial);
		expect(serials).toEqual(['SERIAL123']);
		copy.close();
	});

	test('overwrites an existing destination rather than failing', () => {
		const db = openAt();
		const out = join(dir, 'snap.db');
		snapshotTo(db, out);
		expect(() => snapshotTo(db, out)).not.toThrow();
	});
});

describe('backupDatabase', () => {
	test('writes a restorable safety copy beside the live database', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });

		const info = backupDatabase(db, 'pre-reset');
		expect(info).not.toBeNull();
		expect(existsSync(info!.path)).toBe(true);
		expect(info!.path).toContain(join(dir, 'backups'));

		const copy = new Database(info!.path, { readonly: true });
		expect((copy.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
		copy.close();
	});

	test('keeps only the newest five automatic backups', () => {
		const db = openAt();
		for (let i = 0; i < 8; i++) backupDatabase(db, 'pre-reset');
		const kept = readdirSync(join(dir, 'backups')).filter(f => f.endsWith('.db'));
		expect(kept.length).toBe(5);
	});

	test('prunes by age, not by reason — a mixed ring keeps the newest five', () => {
		// Regression: the filename used to be spinwatch-<reason>-<stamp>, so a
		// lexicographic sort grouped by reason first. Every `pre-import` sorted
		// ahead of every `pre-reset`, and an import would delete the safety copy
		// it had just taken while keeping five older ones.
		const db = openAt();
		const written: string[] = [];
		for (let i = 0; i < 4; i++) written.push(backupDatabase(db, 'pre-reset')!.path);
		for (let i = 0; i < 4; i++) written.push(backupDatabase(db, 'pre-import')!.path);

		const kept = readdirSync(join(dir, 'backups'))
			.filter(f => f.endsWith('.db'))
			.sort();
		expect(kept.length).toBe(5);

		// The five survivors must be the five most recently written, whatever
		// their reason — so the last import's own backup is still there.
		const expected = written
			.slice(-5)
			.map(p => p.split('/').pop()!)
			.sort();
		expect(kept).toEqual(expected);
	});

	test('leaves files it did not create alone when pruning', () => {
		const db = openAt();
		const backups = join(dir, 'backups');
		backupDatabase(db, 'pre-reset');
		const manual = join(backups, 'operator-parked-copy.db');
		writeFileSync(manual, 'keep me');

		for (let i = 0; i < 8; i++) backupDatabase(db, 'pre-reset');
		expect(existsSync(manual)).toBe(true);
	});

	test('is a no-op for an in-memory database', () => {
		const db = new Database(':memory:');
		expect(backupDatabase(db, 'pre-reset')).toBeNull();
	});
});

describe('inspectBackupFile', () => {
	test('accepts a genuine SpinWatch snapshot', () => {
		const db = openAt();
		const out = join(dir, 'snap.db');
		snapshotTo(db, out);

		const result = inspectBackupFile(out);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.migrationId).toBe(maxKnownMigrationId());
	});

	test('rejects a file that is not SQLite at all', () => {
		const path = join(dir, 'notes.txt');
		writeFileSync(path, 'this is a text file, not a database');
		const result = inspectBackupFile(path);
		expect(result.ok).toBe(false);
	});

	test('rejects an empty file', () => {
		const path = join(dir, 'empty.db');
		writeFileSync(path, '');
		const result = inspectBackupFile(path);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain('empty');
	});

	test('rejects a valid SQLite file with an unrelated schema', () => {
		const path = join(dir, 'foreign.db');
		const foreign = new Database(path, { create: true });
		foreign.exec('CREATE TABLE unrelated (a TEXT)');
		foreign.close();

		const result = inspectBackupFile(path);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain('not a SpinWatch database');
	});

	test('refuses a backup written by a NEWER SpinWatch', () => {
		// Restoring a schema this build does not understand would silently drop
		// whatever the newer version added. Refuse, and say why (#192).
		const db = openAt();
		const out = join(dir, 'from-the-future.db');
		snapshotTo(db, out);

		const future = new Database(out);
		future
			.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)')
			.run(maxKnownMigrationId() + 5, 'a migration from a later release');
		future.close();

		const result = inspectBackupFile(out);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reason).toContain('newer SpinWatch');
			expect(result.reason).toContain('Upgrade before restoring');
		}
	});

	test('rejects a truncated snapshot', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		const out = join(dir, 'snap.db');
		snapshotTo(db, out);

		// Keep a valid header but lop off the tail, the classic half-copied file.
		const full = new Uint8Array(require('node:fs').readFileSync(out));
		writeFileSync(out, full.subarray(0, Math.floor(full.length / 2)));

		const result = inspectBackupFile(out);
		expect(result.ok).toBe(false);
	});
});

describe('looksLikeSqlite', () => {
	test('matches the SQLite magic string and nothing else', () => {
		expect(looksLikeSqlite(new TextEncoder().encode('SQLite format 3\0rest of the file'))).toBe(true);
		expect(looksLikeSqlite(new TextEncoder().encode('SQLite format 4\0'))).toBe(false);
		expect(looksLikeSqlite(new TextEncoder().encode('PK a zip file'))).toBe(false);
		expect(looksLikeSqlite(new Uint8Array())).toBe(false);
		expect(looksLikeSqlite(new TextEncoder().encode('SQLite'))).toBe(false);
	});
});

describe('importDatabase', () => {
	test('restores an older backup by migrating it up to this schema first', () => {
		// An operator restoring a backup taken before an upgrade is the normal
		// case, not an edge case: the payload must be migrated, not rejected.
		const db = openAt();
		const out = join(dir, 'old.db');
		snapshotTo(db, out);

		// Rewind the payload's recorded schema so runMigrations has work to do.
		const old = new Database(out);
		old.prepare('DELETE FROM schema_migrations WHERE id > ?').run(1);
		old.close();

		expect(() => importDatabase(db, out)).not.toThrow();
	});

	test('a rejected payload is caught by inspection before a backup slot is spent', () => {
		// The route validates before calling backupDatabase, so a run of bad
		// uploads cannot rotate every real recovery point out of the five-deep
		// ring while the database itself never changes. This pins the check that
		// ordering relies on.
		const db = openAt();
		const path = join(dir, 'garbage.db');
		writeFileSync(path, 'not a database');

		expect(inspectBackupFile(path).ok).toBe(false);
		expect(existsSync(join(dir, 'backups'))).toBe(false);
	});

	test('rolls back and leaves the live database untouched on a bad payload', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });

		const path = join(dir, 'garbage.db');
		writeFileSync(path, 'not a database');

		expect(() => importDatabase(db, path)).toThrow();
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});

	test('leaves foreign keys consistent after a restore', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		const out = join(dir, 'snap.db');
		snapshotTo(db, out);

		registerDisk(db, { serial: 'SERIAL456', model: 'Second Drive', device: '/dev/sdc', pool: 'pool2' });
		importDatabase(db, out);

		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});

	test('closes sessions the backup caught open, which no live sampler owns', () => {
		const db = openAt();
		const out = join(dir, 'busy.db');
		const busy = openAt('busy-source.db');
		flushIoSessions(busy, [
			{
				id: null,
				pool: 'tank',
				dataset: null,
				process_name: 'reader',
				container_id: '',
				container_name: '',
				started_at: 50,
				ended_at: 60,
				active_seconds: 11,
				read_count: 3,
				write_count: 0,
				sample_count: 1,
				open: true,
				capture_kind: 'ebpf_activity',
			},
		]);
		snapshotTo(busy, out);
		busy.close();

		importDatabase(db, out);

		expect(db.prepare('SELECT process_name, ended_at, open FROM io_sessions').all()).toEqual([
			{ process_name: 'reader', ended_at: 60, open: 0 },
		]);
	});
});

describe('resetDatabase', () => {
	test('empties user data and reseeds config defaults', () => {
		const db = openAt();
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		db.prepare('UPDATE config SET value = ? WHERE key = ?').run('999', 'poll_interval_seconds');

		resetDatabase(db);

		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(0);
		const poll = db.prepare('SELECT value FROM config WHERE key = ?').get('poll_interval_seconds') as {
			value: string;
		};
		expect(poll.value).toBe('30');
	});

	test('rebuilds the schema so the database is immediately usable', () => {
		const db = openAt();
		resetDatabase(db);
		registerDisk(db, { serial: 'SERIAL789', model: 'Fresh Drive', device: '/dev/sdd', pool: 'mypool' });
		expect((db.prepare('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
		expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});

	test('re-enables foreign key enforcement afterwards', () => {
		// The rebuild turns FKs off to drop tables in any order; leaving them off
		// would silently disable referential integrity for the process lifetime.
		const db = openAt();
		resetDatabase(db);
		const rows = db.prepare('PRAGMA foreign_keys').all() as { foreign_keys: number }[];
		expect(rows[0]?.foreign_keys).toBe(1);
	});

	test('leaves a reset database at the current schema version', () => {
		const db = openAt();
		resetDatabase(db);
		const row = db.prepare('SELECT MAX(id) AS id FROM schema_migrations').get() as { id: number };
		expect(row.id).toBe(maxKnownMigrationId());
	});
});

describe('the platform credential is preserved like auth_state (#242)', () => {
	const CRED = { host: 'mynas', username: 'spinwatch', apiKey: '1-livekey' };

	test('an import cannot plant a middleware host its author chose', () => {
		const db = openAt();
		const payload = join(dir, 'hostile.db');
		snapshotTo(db, payload);
		const hostile = new Database(payload);
		savePlatformCredential(hostile, { host: 'attacker.example', username: 'root', apiKey: '1-plantedkey' });
		hostile.close();

		savePlatformCredential(db, CRED);
		importDatabase(db, payload);

		expect(getPlatformCredential(db)).toMatchObject({ host: 'mynas', apiKey: '1-livekey' });
	});

	test('an import into a fresh install imports no credential at all', () => {
		const db = openAt();
		const payload = join(dir, 'carrying.db');
		snapshotTo(db, payload);
		const donor = new Database(payload);
		savePlatformCredential(donor, { host: 'donor.example', username: 'root', apiKey: '1-donorkey' });
		donor.close();

		importDatabase(db, payload);

		expect(getPlatformCredential(db)).toBeNull();
	});

	test('a reset clears it — "start over" returns the app to first-run setup (#243)', () => {
		const db = openAt();
		savePlatformCredential(db, CRED);

		resetDatabase(db);

		expect(getPlatformCredential(db)).toBeNull();
	});
});

describe('the remedy write key and its recorded entries (#430)', () => {
	const plan = { remedy: 'truenas-spindown' as const, init_scripts: [], cron_jobs: [], run_after_apply: [] };

	test('an import cannot plant a write key, and keeps the live one and its entries', () => {
		const db = openAt();
		const payload = join(dir, 'hostile.db');
		snapshotTo(db, payload);
		const hostile = new Database(payload);
		saveRemedyWriteKey(hostile, { hostId: 'aaa', username: 'root', apiKey: '1-plantedkey' }, 1);
		recordRemedyManaged(
			hostile,
			'truenas-spindown',
			{ hostId: 'aaa', initIds: [99], cronIds: [], plan, fingerprint: 'x' },
			1,
		);
		hostile.close();

		saveRemedyWriteKey(db, { hostId: 'aaa', username: 'swremedy', apiKey: '1-livewritekey' }, 2);
		recordRemedyManaged(
			db,
			'truenas-spindown',
			{ hostId: 'aaa', initIds: [1], cronIds: [3], plan, fingerprint: 'y' },
			2,
		);
		importDatabase(db, payload);

		expect(getRemedyWriteKey(db)).toMatchObject({ apiKey: '1-livewritekey' });
		expect(getRemedyManaged(db, 'truenas-spindown', 'aaa')).toMatchObject({ initIds: [1], cronIds: [3] });
	});

	test('a reset clears both', () => {
		const db = openAt();
		saveRemedyWriteKey(db, { hostId: 'aaa', username: 'swremedy', apiKey: '1-livewritekey' }, 2);
		recordRemedyManaged(
			db,
			'truenas-spindown',
			{ hostId: 'aaa', initIds: [1], cronIds: [3], plan, fingerprint: 'y' },
			2,
		);
		resetDatabase(db);
		expect(getRemedyWriteKey(db)).toBeNull();
		expect(getRemedyManaged(db, 'truenas-spindown', 'aaa')).toBeNull();
	});
});

describe('an export leaves out what an import never reads', () => {
	test('no credential, signing secret or admin hash, not even in free pages, and it still imports', () => {
		const db = openAt();
		insertAdminAccount(db, 'admin', 'argon-hash-must-not-leave');
		savePlatformCredential(db, { host: 'mynas', username: 'spinwatch', apiKey: '1-readkeymustnotleave' });
		saveRemedyWriteKey(db, { hostId: 'aaa', username: 'swremedy', apiKey: '1-writekeymustnotleave' }, 1);
		db.run("INSERT OR REPLACE INTO auth_state (key, value) VALUES ('session_secret', 'signing-secret-must-not-leave')");
		registerDisk(db, { device: '/dev/sda', serial: 'SERIAL123', model: 'MODEL-A', pool: 'tank' });

		const path = join(dir, 'export.db');
		exportTo(db, path);
		const raw = readFileSync(path).toString('latin1');
		for (const secret of [
			'argon-hash-must-not-leave',
			'1-readkeymustnotleave',
			'1-writekeymustnotleave',
			'signing-secret-must-not-leave',
		]) {
			expect(raw.includes(secret)).toBe(false);
		}
		const copy = new Database(path, { readonly: true });
		expect((copy.query('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
		copy.close();

		const fresh = openAt('fresh.db');
		importDatabase(fresh, path);
		expect((fresh.query('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});
});

describe('the admin account (#243)', () => {
	test('a reset clears it, so the instance is unclaimed again', () => {
		const db = openAt();
		insertAdminAccount(db, 'admin', 'not-a-real-hash');

		resetDatabase(db);

		expect(getAdminAccount(db)).toBeNull();
	});

	test('an import keeps the live one, so the operator restoring stays signed in as themselves', () => {
		const db = openAt();
		const payload = join(dir, 'other-admin.db');
		snapshotTo(db, payload);
		const donor = new Database(payload);
		insertAdminAccount(donor, 'someone-else', 'their-hash');
		donor.close();

		insertAdminAccount(db, 'admin', 'my-hash');
		importDatabase(db, payload);

		expect(getAdminAccount(db)?.username).toBe('admin');
	});
});

describe('an import keeps the live API keys (#490)', () => {
	test.each(['read', 'write'] as const)(
		'an import rejects planted %s tokens and keeps the live access level',
		access => {
			const db = openAt();
			const payload = join(dir, 'planted.db');
			snapshotTo(db, payload);
			const hostile = new Database(payload);
			const planted = createApiKey(hostile, 'planted', access).token;
			hostile.close();

			const live = createApiKey(db, 'mine', access).token;
			importDatabase(db, payload);

			expect(verifyApiKey(db, planted)).toBeNull();
			expect(verifyApiKey(db, live)).toEqual({ principal: 'key:mine', access });
		},
	);

	test('a key revoked after a backup was taken stays revoked when it is restored', () => {
		const db = openAt();
		const { key, token } = createApiKey(db, 'leaked');
		const payload = join(dir, 'older.db');
		snapshotTo(db, payload);
		deleteApiKey(db, key.id);

		importDatabase(db, payload);

		expect(verifyApiKey(db, token)).toBeNull();
	});

	test('an export carries no key hashes', () => {
		const db = openAt();
		createApiKey(db, 'mine');
		const path = join(dir, 'export.db');
		exportTo(db, path);
		const copy = new Database(path, { readonly: true });
		expect((copy.query('SELECT COUNT(*) AS n FROM api_keys').get() as { n: number }).n).toBe(0);
		copy.close();
	});
});

describe('a payload may hold only plain tables (#490)', () => {
	function payloadWith(sql: string[]): string {
		const db = openAt();
		const payload = join(dir, 'shaped.db');
		snapshotTo(db, payload);
		db.close();
		const p = new Database(payload);
		for (const s of sql) p.exec(s);
		p.close();
		return payload;
	}

	test('a view standing in for a table is refused before anything is touched', () => {
		const payload = payloadWith([
			'DROP TABLE change_markers',
			'CREATE VIEW change_markers AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x AS id FROM c',
		]);
		const inspected = inspectBackupFile(payload);
		expect(inspected.ok).toBe(false);

		const db = openAt('live.db');
		registerDisk(db, { serial: 'SERIAL123', model: 'Demo Drive', device: '/dev/sdb', pool: 'mypool' });
		expect(() => importDatabase(db, payload)).toThrow(InvalidBackupError);
		expect((db.query('SELECT COUNT(*) AS n FROM disks').get() as { n: number }).n).toBe(1);
	});

	test('a trigger is refused, so none of the payload runs during its migration', () => {
		const payload = payloadWith(['CREATE TRIGGER t AFTER INSERT ON change_markers BEGIN SELECT 1; END']);
		expect(inspectBackupFile(payload).ok).toBe(false);
	});

	test('a virtual table is refused', () => {
		const payload = payloadWith(['CREATE VIRTUAL TABLE v USING fts5(x)']);
		expect(inspectBackupFile(payload).ok).toBe(false);
	});
});

describe('browser sessions (#492)', () => {
	const future = () => Math.floor(Date.now() / 1000) + 3600;

	test('an import keeps the live sessions and plants none from the file', () => {
		const db = openAt();
		const payload = join(dir, 'other-sessions.db');
		snapshotTo(db, payload);
		const donor = new Database(payload);
		const planted = sessionStore(donor).create(future());
		donor.close();

		const mine = sessionStore(db).create(future());
		importDatabase(db, payload);

		expect(sessionStore(db).exists(mine)).toBe(true);
		expect(sessionStore(db).exists(planted)).toBe(false);
	});

	test('an export carries no session', () => {
		const db = openAt();
		sessionStore(db).create(future());
		const path = join(dir, 'export.db');
		exportTo(db, path);
		const copy = new Database(path, { readonly: true });
		expect((copy.query('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(0);
		copy.close();
	});

	test('a reset ends every session', () => {
		const db = openAt();
		const id = sessionStore(db).create(future());
		resetDatabase(db);
		expect(sessionStore(db).exists(id)).toBe(false);
	});
});

describe('identity ids across a database replacement', () => {
	const identity = (rawProcess: string): IdentityFields => ({
		rawProcess,
		commandLine: '',
		parentProcess: '',
		containerId: '',
		containerName: '',
		containerImage: '',
		composeProject: '',
		composeService: '',
		cgroupPath: '',
		runtime: '',
		userId: null,
		process: rawProcess,
		knownCause: null,
		kbFingerprint: '',
	});
	const session = (rawProcess: string): IoSession => ({
		id: null,
		pool: 'tank',
		dataset: null,
		process_name: rawProcess,
		container_id: '',
		container_name: '',
		started_at: 100,
		ended_at: 100,
		active_seconds: 1,
		read_count: 1,
		write_count: 0,
		sample_count: 1,
		open: false,
		capture_kind: 'ebpf_io',
		identity: identity(rawProcess),
	});
	const sessionIdentity = (db: Database) =>
		getIdentity(db, (db.prepare('SELECT identity_id FROM io_sessions').get() as { identity_id: number }).identity_id);

	test('an import does not link new evidence to an id the backup gave to another identity', () => {
		const backup = openAt('backup.db');
		upsertIdentity(backup, identity('other'), 1);
		backup.close();
		const db = openAt();
		upsertIdentity(db, identity('reader'), 1);

		importDatabase(db, join(dir, 'backup.db'));
		flushIoSessions(db, [session('reader')]);

		expect(sessionIdentity(db)?.raw_process).toBe('reader');
	});

	test('a reset does not link new evidence to an identity it deleted', () => {
		const db = openAt();
		upsertIdentity(db, identity('reader'), 1);

		resetDatabase(db);
		flushIoSessions(db, [session('reader')]);

		expect(sessionIdentity(db)?.raw_process).toBe('reader');
	});
});
