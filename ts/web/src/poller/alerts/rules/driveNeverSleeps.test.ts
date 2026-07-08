import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { driveNeverSleepsRule } from './driveNeverSleeps';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

function session(db: ReturnType<typeof openMemoryDb>, startedAgo: number): void {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - startedAgo, NOW);
}

describe('driveNeverSleepsRule', () => {
	test('raises the never-sleeps advisory for a drive spinning through the window', () => {
		const db = openMemoryDb();
		session(db, 8 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A', label: 'tank-1' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 8 * D);

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.title).toBe('tank-1 has not slept in 3 days');
	});

	test('prefers the standby-lost diagnosis when the drive slept before the restart', () => {
		const db = openMemoryDb();
		// Old session covering the sleeping era, current session started 2d ago.
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			NOW - 16 * D,
			NOW - 2 * D,
			NOW - 2 * D,
		);
		session(db, 2 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A', label: 'tank-1' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 10 * D);
		for (let day = 9; day >= 3; day--) {
			insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - day * D);
			insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - day * D + 12 * H);
		}
		// Nothing but spinning since the 2d-ago restart.

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.title).toBe('tank-1 stopped sleeping after restart');
		expect(drafts[0]!.detail).toContain('hdparm');
	});

	test('silent for a drive that slept within the window', () => {
		const db = openMemoryDb();
		session(db, 8 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 8 * D);
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 1 * D);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 20 * H);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a drive that is currently asleep (long nap, no transitions)', () => {
		const db = openMemoryDb();
		session(db, 8 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 5 * D);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent without enough history or coverage', () => {
		const db = openMemoryDb();
		session(db, 8 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 1 * D); // first seen yesterday
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);

		const db2 = openMemoryDb();
		session(db2, 1 * H); // barely any coverage
		registerDisk(db2, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db2, '/dev/sda', 'ACTIVE', 'spinning', NOW - 8 * D);
		expect(driveNeverSleepsRule.evaluate(ctx(db2))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		session(db, 8 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 8 * D);
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(driveNeverSleepsRule.evaluate(stale)).toEqual([]);
	});
});
