import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { insertWake, openMemoryDb, registerDisk } from './index';
import { _resetIdentityCache, type IdentityFields, identityHash, upsertIdentity } from './identities';
import { maskStoredSecrets } from './maskStoredSecrets';
import { migrations, runMigrations } from './migrations';
import { readRegistry, reconcileScheduledTasks } from './queries/scheduledTasks';

const fields = (commandLine: string): IdentityFields => ({
	rawProcess: 'fictional-sync',
	commandLine,
	parentProcess: 'cron',
	containerId: '',
	containerName: '',
	runtime: '',
	userId: 0,
	cgroupPath: '',
	process: 'fictional-sync',
	samplePath: '',
	containerImage: '',
	composeProject: '',
	composeService: '',
	knownCause: null,
	kbFingerprint: '',
});

test('migration 28 merges identities that differed only by a secret, keeping their history', () => {
	const db = new Database(':memory:');
	db.exec('PRAGMA foreign_keys = ON');
	runMigrations(
		db,
		migrations.filter(migration => migration.id < 28),
	);
	const first = upsertIdentity(db, fields('fictional-sync --password=one /mnt/a'), 100);
	const second = upsertIdentity(db, fields('fictional-sync --password=two /mnt/a'), 300);
	const plain = upsertIdentity(db, fields('fictional-sync /mnt/a'), 200);
	registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL123' }, 100);
	const { wakeEventId } = insertWake(db, { device: '/dev/sdb', pool: 'pool2', woken_at: 300, attributions: [] });
	db.run(
		`INSERT INTO wake_attributions
		   (wake_event_id, process_name, pool, source, is_primary, confidence, read_count, write_count, first_event_at, last_event_at)
		 VALUES (?, 'fictional-sync', 'pool2', 'file', 1, 'high', 0, 1, 299, 299)`,
		[wakeEventId],
	);
	db.run('UPDATE wake_attributions SET identity_id = ? WHERE wake_event_id = ?', [second, wakeEventId]);
	db.run(
		`INSERT INTO io_sessions (process_name, pool, identity_id, started_at, ended_at) VALUES ('fictional-sync', 'pool2', ?, 0, 10)`,
		[first],
	);
	db.run('INSERT INTO attribution_audit (identity_id, at, kb_fingerprint) VALUES (?, 300, ?)', [second, 'example']);
	const rollup = db.prepare(
		`INSERT INTO io_rollup_hourly (pool, hour_start, proc_key, identity_id, process_name, active_seconds, sessions, last_at)
		 VALUES ('pool2', 3600, ?, ?, 'fictional-sync', ?, 1, ?)`,
	);
	rollup.run(`i:${first}`, first, 5, 10);
	rollup.run(`i:${second}`, second, 7, 20);

	runMigrations(
		db,
		migrations.filter(migration => migration.id <= 28),
	);
	expect(db.prepare('SELECT name FROM schema_migrations WHERE id = 28').get()).toEqual({
		name: 'mask credentials in stored command lines (#608)',
	});

	const rows = db
		.prepare('SELECT id, command_line, first_seen, last_seen FROM attribution_identities ORDER BY id')
		.all();
	expect(rows).toEqual([
		{ id: first, command_line: 'fictional-sync --password=[redacted] /mnt/a', first_seen: 100, last_seen: 300 },
		{ id: plain, command_line: 'fictional-sync /mnt/a', first_seen: 200, last_seen: 200 },
	]);
	expect(db.prepare('SELECT identity_id FROM wake_attributions').get()).toEqual({ identity_id: first });
	expect(db.prepare('SELECT identity_id FROM io_sessions').get()).toEqual({ identity_id: first });
	expect(db.prepare('SELECT identity_id, at, kb_fingerprint FROM attribution_audit').all()).toEqual([
		{ identity_id: first, at: 300, kb_fingerprint: 'example' },
	]);
	expect(db.prepare('SELECT proc_key, active_seconds, sessions, last_at FROM io_rollup_hourly').all()).toEqual([
		{ proc_key: `i:${first}`, active_seconds: 12, sessions: 2, last_at: 20 },
	]);

	_resetIdentityCache(db);
	expect(upsertIdentity(db, fields('fictional-sync --password=[redacted] /mnt/a'), 400)).toBe(first);
	expect(JSON.stringify(db.prepare('SELECT * FROM attribution_identities').all())).not.toMatch(/one|two/);
	db.close();
});

test('masks a lone identity in place, with the hash a new capture would get', () => {
	const db = openMemoryDb();
	const id = upsertIdentity(db, fields('sshpass -p fictional-secret rsync /mnt/a host:/b'), 100);
	maskStoredSecrets(db);
	const row = db.prepare('SELECT id, command_line, identity_hash FROM attribution_identities').get();
	const masked = 'sshpass -p [redacted] rsync /mnt/a host:/b';
	expect(row).toEqual({ id, command_line: masked, identity_hash: identityHash(fields(masked)) });
	db.close();
});

test('rewrites a cron task so the next sync does not read it as renamed', () => {
	const db = openMemoryDb();
	const raw = {
		timezone: 'UTC',
		covered: ['cron'],
		tasks: [
			{
				kind: 'cron',
				id: 3,
				name: 'dump',
				command: 'PGPASSWORD=fictional-secret pg_dump mydb',
				schedule: { minute: '0', hour: '3', dom: '*', month: '*', dow: '*' },
			},
		],
	};
	const unmasked = readRegistry(raw)!;
	unmasked.tasks[0]!.command = raw.tasks[0]!.command;
	reconcileScheduledTasks(db, unmasked, 100);
	maskStoredSecrets(db);
	reconcileScheduledTasks(db, readRegistry(raw)!, 200);
	expect(db.prepare('SELECT command, retired_at, last_seen_at FROM scheduled_tasks').all()).toEqual([
		{ command: 'PGPASSWORD=[redacted] pg_dump mydb', retired_at: null, last_seen_at: 200 },
	]);
	db.close();
});
