import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from './index';

// #60: without this, a new drive on a departed one's path left two open rows
// and getDiskIdByDevice chose between them with .get().
describe('one open pool membership per device', () => {
	test('refuses a second open membership on the same device', () => {
		const db = openMemoryDb();
		db.exec("INSERT INTO disks (id, serial) VALUES (1, 'SERIAL_X'), (2, 'SERIAL_Y')");
		db.exec("INSERT INTO pool_memberships (disk_id, pool, device) VALUES (1, 'pool2', '/dev/sdb')");
		expect(() =>
			db.exec("INSERT INTO pool_memberships (disk_id, pool, device) VALUES (2, 'pool2', '/dev/sdb')"),
		).toThrow();
	});

	test('allows a new open membership once the old one is closed', () => {
		const db = openMemoryDb();
		db.exec("INSERT INTO disks (id, serial) VALUES (1, 'SERIAL_X'), (2, 'SERIAL_Y')");
		db.exec(`INSERT INTO pool_memberships (disk_id, pool, device, joined_at, left_at)
             VALUES (1, 'pool2', '/dev/sdb', 100, 150)`);
		expect(() =>
			db.exec("INSERT INTO pool_memberships (disk_id, pool, device, joined_at) VALUES (2, 'pool2', '/dev/sdb', 200)"),
		).not.toThrow();
		expect(db.prepare('SELECT COUNT(*) AS n FROM pool_memberships').get()).toEqual({ n: 2 });
	});
});
