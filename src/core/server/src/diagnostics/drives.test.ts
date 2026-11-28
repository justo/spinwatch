import { expect, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../db';
import { createDiagnosticAliases } from './aliases';
import { collectDiagnosticDrives } from './drives';

test('exports linked cached topology without captured identifiers', () => {
	const db = openMemoryDb();
	const disk = registerDisk(
		db,
		{ device: '/dev/sdb', pool: 'fixture-pool', model: 'private-model-token', serial: 'fixture-serial' },
		100,
	);
	db.prepare("INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, 'STANDBY', 'sleep', 120)").run(
		disk,
	);
	db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('pool_status', ?)").run(
		JSON.stringify({
			'fixture-pool': {
				health: 'ONLINE',
				status_text: 'private-status',
				vdevs: [
					{
						device: '/dev/sdb1',
						group: 'mirror-0',
						class: 'data',
						rotational: true,
						state: 'ONLINE',
						read: 0,
						write: 0,
						cksum: 0,
					},
					{ device: '/dev/sdc1', group: 'mirror-0', class: 'cache', rotational: false, state: 'ONLINE' },
				],
			},
		}),
	);
	const report = collectDiagnosticDrives(db, createDiagnosticAliases(), 180);
	expect(report.disks[0]!.tier).toBe('sleep');
	expect(report.disks[0]!.state_age_minutes).toBe(1);
	expect(report.disks[0]!.last_seen_age_minutes).toBe(1);
	expect(report.topology_status).toBe('available');
	expect(report.pools[0]!.leaves[0]!.group_kind).toBe('mirror');
	expect(report.pools[0]!.leaves[0]!.disk).toBe(report.disks[0]!.id);
	expect(report.pools[0]!.leaves[1]!.disk).toBeNull();
	expect(report.pools[0]!.leaves[1]!.rotational).toBe(false);
	expect(report.pools[0]!.leaves[0]!.group).toBe(report.pools[0]!.leaves[1]!.group);
	const text = JSON.stringify(report);
	for (const secret of ['fixture-pool', 'private-model-token', 'fixture-serial', '/dev/', 'mirror-0', 'private-status'])
		expect(text).not.toContain(secret);
	db.close();
});

test('marks an oversized cached snapshot truncated', () => {
	const db = openMemoryDb();
	db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('pool_status', ?)").run('x'.repeat(1_000_001));
	const report = collectDiagnosticDrives(db, createDiagnosticAliases(), 180);
	expect(report.truncated).toBe(true);
	expect(report.topology_status).toBe('too_large');
	expect(report.pools).toEqual([]);
	db.close();
});

test('distinguishes absent, empty, and invalid snapshots and rejects future timestamps', () => {
	const db = openMemoryDb();
	const disk = registerDisk(db, { device: '/dev/sdb', pool: 'fixture-pool' }, 500);
	db.prepare("INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, 'STANDBY', 'sleep', 600)").run(
		disk,
	);
	const collect = () => collectDiagnosticDrives(db, createDiagnosticAliases(), 180);
	expect(collect().topology_status).toBe('missing');
	expect(collect().disks[0]!.state_age_minutes).toBeNull();
	db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('pool_status', '{}')").run();
	expect(collect().topology_status).toBe('available');
	db.prepare("UPDATE config SET value = 'invalid' WHERE key = 'pool_status'").run();
	expect(collect().topology_status).toBe('invalid');
	db.close();
});
