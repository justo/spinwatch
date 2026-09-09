import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { runMigrations } from './migrations';

// Migration 28 creates a unique index over data that the bug it fixes may
// already have violated. If dedupe and index creation disagree, boot fails.
describe('migration 28 on an already-corrupted database', () => {
	function upTo27(): Database {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(db);
		return db;
	}

	test('closes duplicate open memberships on one device, keeping the newest', () => {
		const db = upTo27();
		db.exec("INSERT INTO disks (id, serial) VALUES (1, 'SERIAL_X'), (2, 'SERIAL_Y')");
		// Simulate a database written by the pre-fix code: the index does not
		// exist yet there, so it has to come off before the duplicates go in.
		db.exec('DROP INDEX IF EXISTS idx_one_active_membership_per_device');
		db.exec('DROP INDEX IF EXISTS idx_one_active_membership');
		db.exec('DELETE FROM pool_memberships');
		db.exec(`INSERT INTO pool_memberships (id, disk_id, pool, device, joined_at, left_at)
             VALUES (1, 1, 'pool2', '/dev/sdb', 100, NULL), (2, 2, 'pool2', '/dev/sdb', 200, NULL)`);

		// Re-running migrations is what a boot on this build does.
		db.exec('DELETE FROM schema_migrations WHERE id >= 28');
		runMigrations(db);

		const open = db.prepare('SELECT disk_id FROM pool_memberships WHERE left_at IS NULL').all();
		expect(open).toEqual([{ disk_id: 2 }]); // newest joined_at wins
	});

	test('the index then refuses a second open membership on the same device', () => {
		const db = upTo27();
		db.exec("INSERT INTO disks (id, serial) VALUES (1, 'SERIAL_X'), (2, 'SERIAL_Y')");
		db.exec('DELETE FROM pool_memberships');
		db.exec("INSERT INTO pool_memberships (disk_id, pool, device) VALUES (1, 'pool2', '/dev/sdb')");
		expect(() =>
			db.exec("INSERT INTO pool_memberships (disk_id, pool, device) VALUES (2, 'pool2', '/dev/sdb')"),
		).toThrow();
	});

	test('leaves closed memberships on the same device alone', () => {
		const db = upTo27();
		db.exec("INSERT INTO disks (id, serial) VALUES (1, 'SERIAL_X'), (2, 'SERIAL_Y')");
		db.exec('DELETE FROM pool_memberships');
		db.exec('DROP INDEX IF EXISTS idx_one_active_membership_per_device');
		db.exec(`INSERT INTO pool_memberships (disk_id, pool, device, joined_at, left_at)
             VALUES (1, 'pool2', '/dev/sdb', 100, 150), (2, 'pool2', '/dev/sdb', 200, NULL)`);
		db.exec('DELETE FROM schema_migrations WHERE id >= 28');
		runMigrations(db);
		expect(db.prepare('SELECT COUNT(*) AS n FROM pool_memberships').get()).toEqual({ n: 2 });
	});
});
