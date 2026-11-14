import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { migrations, runMigrations } from '../migrations';
import { openMemoryDb } from '../index';
import { savePlatformCredential, deletePlatformCredential } from './platformCredential';
import { upsertConfig } from './config';
import { currentRemedyHostId } from './remedyTarget';
import { getRemedyManaged } from './remedyManaged';
import { getRemedyWriteKey } from './remedyWriteKey';

describe('NAS identity persistence', () => {
	test.each(['mynas', null])('address migration leaves a legacy key paused with connection %s', host => {
		const db = new Database(':memory:');
		try {
			runMigrations(
				db,
				migrations.filter(m => m.id <= 21),
			);
			if (host) savePlatformCredential(db, { host, username: 'reader', apiKey: 'demo-read-key' });
			db.query("INSERT INTO remedy_write_credential VALUES (1, 'writer', 'demo-key', 1, 'aaa')").run();
			runMigrations(db);
			expect(getRemedyWriteKey(db)).toMatchObject({ apiKey: 'demo-key', hostId: 'aaa', address: null });
		} finally {
			db.close();
		}
	});
	test('replaying migration history preserves existing identity bindings', () => {
		const db = openMemoryDb();
		db.query(
			"INSERT INTO remedy_write_credential (id, username, api_key, updated_at, host_id) VALUES (1, 'writer', 'demo-key', 1, 'aaa')",
		).run();
		db.query("INSERT INTO remedy_managed VALUES ('truenas-spindown', 'aaa', '[1]', '[3]', '{}', 'fp', 1)").run();
		db.query('DELETE FROM schema_migrations WHERE id > 1').run();
		runMigrations(db);
		expect(getRemedyWriteKey(db)?.hostId).toBe('aaa');
		expect(getRemedyManaged(db, 'truenas-spindown', 'aaa')?.initIds).toEqual([1]);
	});
	test('migration preserves legacy records without assigning them to an unverified NAS', () => {
		const db = new Database(':memory:');
		runMigrations(
			db,
			migrations.filter(m => m.id <= 18),
		);
		db.query("INSERT INTO remedy_write_credential VALUES (1, 'writer', 'demo-key', 1)").run();
		db.query("INSERT INTO remedy_managed VALUES ('truenas-spindown', '[1]', '[3]', '{}', 'fp', 1)").run();
		runMigrations(db);
		expect(getRemedyWriteKey(db)?.hostId).toBeNull();
		expect(getRemedyManaged(db, 'truenas-spindown', 'aaa')).toBeNull();
		expect(db.query('SELECT host_id, init_ids FROM remedy_managed').all()).toEqual([{ host_id: '', init_ids: '[1]' }]);
	});
	test('changing or deleting the read connection invalidates its cached identity', () => {
		const db = openMemoryDb();
		const save = () => savePlatformCredential(db, { host: 'mynas', username: 'reader', apiKey: 'demo-key' });
		const first = save();
		upsertConfig(db, { remedy_host_id: 'aaa', remedy_host_revision: String(first.revision) });
		expect(currentRemedyHostId(db)).toBe('aaa');
		save();
		expect(currentRemedyHostId(db)).toBeNull();
		deletePlatformCredential(db);
		save();
		expect(currentRemedyHostId(db)).toBeNull();
	});
});
