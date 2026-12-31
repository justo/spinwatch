import { describe, expect, it } from 'bun:test';
import { openMemoryDb, registerDisk, getDiskIdByDevice } from './index';

describe('registerDisk across a drive replacement', () => {
	it('gives a new serial on a reused device path its own disk row', () => {
		const db = openMemoryDb();
		const failing = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_X', model: 'OldModel' });
		const replacement = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_Y', model: 'NewModel' });

		expect(replacement).not.toBe(failing);
		const disks = db.prepare('SELECT id, serial, model FROM disks ORDER BY id').all();
		expect(disks).toEqual([
			{ id: failing, serial: 'SERIAL_X', model: 'OldModel' },
			{ id: replacement, serial: 'SERIAL_Y', model: 'NewModel' },
		]);
	});

	it('closes the departed disk’s membership so the path resolves to one disk', () => {
		const db = openMemoryDb();
		const failing = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_X' });
		const replacement = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_Y' });

		const open = db
			.prepare('SELECT disk_id FROM pool_memberships WHERE device = ? AND left_at IS NULL')
			.all('/dev/sdb') as { disk_id: number }[];
		expect(open).toEqual([{ disk_id: replacement }]);
		expect(getDiskIdByDevice(db, '/dev/sdb')).toBe(replacement);

		// The old disk's history stays; only its membership closed.
		const left = db.prepare('SELECT left_at FROM pool_memberships WHERE disk_id = ?').get(failing) as {
			left_at: number | null;
		};
		expect(left.left_at).not.toBeNull();
	});

	it('keeps states written after the swap off the departed disk', () => {
		const db = openMemoryDb();
		const failing = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_X' });
		const replacement = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_Y' });
		expect(getDiskIdByDevice(db, '/dev/sdb')).not.toBe(failing);
		expect(getDiskIdByDevice(db, '/dev/sdb')).toBe(replacement);
	});

	it('never lets an unidentified drive inherit the named occupant’s row', () => {
		const db = openMemoryDb();
		const known = registerDisk(db, { device: '/dev/sdb', serial: 'SERIAL_X', model: 'OldModel' }, 100);
		const anonymous = registerDisk(db, { device: '/dev/sdb', model: 'NewModel' }, 200);
		expect(anonymous).not.toBe(known);
		expect(db.query('SELECT model, last_seen_at FROM disks WHERE id = ?').get(known)).toEqual({
			model: 'OldModel',
			last_seen_at: 100,
		});
	});

	it('still matches a serial-less drive by its device path', () => {
		const db = openMemoryDb();
		const first = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: null, model: 'NoSerial' });
		const again = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: null, model: 'NoSerial' });
		expect(again).toBe(first);
		expect(db.prepare('SELECT COUNT(*) AS n FROM disks').get()).toEqual({ n: 1 });
	});

	it('follows a drive that moved to a different path, without forking a row', () => {
		const db = openMemoryDb();
		const disk = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_X' });
		const after = registerDisk(db, { device: '/dev/sdc', pool: 'pool2', serial: 'SERIAL_X' });
		expect(after).toBe(disk);
		expect(getDiskIdByDevice(db, '/dev/sdc')).toBe(disk);
		expect(getDiskIdByDevice(db, '/dev/sdb')).toBeNull();
	});

	// Two drives trading places across a reboot — the case that breaks if stale
	// memberships are closed in the wrong order.
	it('survives two drives swapping device paths', () => {
		const db = openMemoryDb();
		const a = registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_A' });
		const b = registerDisk(db, { device: '/dev/sdc', pool: 'pool2', serial: 'SERIAL_B' });

		registerDisk(db, { device: '/dev/sdc', pool: 'pool2', serial: 'SERIAL_A' });
		registerDisk(db, { device: '/dev/sdb', pool: 'pool2', serial: 'SERIAL_B' });

		expect(getDiskIdByDevice(db, '/dev/sdc')).toBe(a);
		expect(getDiskIdByDevice(db, '/dev/sdb')).toBe(b);
		expect(db.prepare('SELECT COUNT(*) AS n FROM disks').get()).toEqual({ n: 2 });
	});
});
