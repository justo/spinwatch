import { describe, test, expect } from 'bun:test';
import { insertState, openMemoryDb, registerDisk, raiseAlert } from '../../../db';
import type { AlertContext } from '../types';
import { driveVanishedRule } from './driveVanished';

const NOW = Math.floor(Date.now() / 1000);

function ctx(db: ReturnType<typeof openMemoryDb>, config: Record<string, string> = {}): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10), ...config }, now: NOW };
}

function setLastSeen(db: ReturnType<typeof openMemoryDb>, diskId: number, at: number | null): void {
	db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?').run(at, diskId);
}

describe('driveVanishedRule', () => {
	test('silent while every drive is fresh', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' }); // stamps last_seen = now
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('raises critical for a stale drive with an open membership', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A', label: 'tank-1' });
		setLastSeen(db, id, NOW - 3600);

		const drafts = driveVanishedRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(String(id));
		expect(drafts[0]!.severity).toBe('critical');
		expect(drafts[0]!.title).toBe('Drive missing: tank-1');
		expect(drafts[0]!.context).toMatchObject({ pool: 'tank', device: '/dev/sda' });
	});

	test('a drive in a switched-off pool is not missing (#143)', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, NOW - 3600);
		db.prepare("INSERT INTO disabled_pools (pool) VALUES ('tank')").run();
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a brief absence within the grace window stays silent', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, NOW - 60); // two missed 30s ticks — under the 150s floor
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('grace scales with the configured poll interval', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, NOW - 400); // stale for 30s polls (150s), fresh for 120s polls (600s)
		expect(driveVanishedRule.evaluate(ctx(db, { poll_interval_seconds: '120' }))).toEqual([]);
		expect(driveVanishedRule.evaluate(ctx(db))).toHaveLength(1);
	});

	test('suppressed while probe contact is stale — probe_unreachable owns outages', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, NOW - 3600);
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(driveVanishedRule.evaluate(stale)).toEqual([]);
	});

	test('never-stamped disks (NULL) are skipped', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, null);
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('skips disks whose pool has an active topology_change alert', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		setLastSeen(db, id, NOW - 3600);
		raiseAlert(db, { key: 'topology_change:tank', rule: 'topology_change', severity: 'critical', title: 't' });
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});

	test('skips pool-less devices behind a dev-keyed topology alert', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sdz', serial: 'S-Z' }); // pool '' (allowlist device)
		setLastSeen(db, id, NOW - 3600);
		raiseAlert(db, {
			key: 'topology_change:dev:/dev/sdz',
			rule: 'topology_change',
			severity: 'critical',
			title: 't',
		});
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);
	});
});

describe('driveVanishedRule — unsupported drives (#356)', () => {
	test('presence still applies to a drive whose power state is never read', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: 'SERIAL123' });
		insertState(db, '/dev/sdc', 'UNSUPPORTED', 'unsupported', NOW - 7200);
		expect(driveVanishedRule.evaluate(ctx(db))).toEqual([]);

		setLastSeen(db, id, NOW - 3600);
		expect(driveVanishedRule.evaluate(ctx(db)).map(d => d.key)).toEqual([String(id)]);
	});
});
