import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../db';
import { programs } from '../poller/attribution/knowledge/registry';
import { createDiagnosticAliases } from './aliases';
import { collectDiagnosticProcesses } from './processes';

const now = 2_000_000;

describe('diagnostic process observations', () => {
	test('includes only recent identities and exposes presence, never captured strings or stale IDs', () => {
		const db = openMemoryDb();
		const insert = db.prepare(`INSERT INTO attribution_identities
			(identity_hash, raw_process, command_line, container_name, known_cause, first_seen, last_seen)
			VALUES (?, ?, ?, ?, ?, ?, ?)`);
		insert.run(
			'hash-secret',
			'secret-process',
			'/private/secret --token=secret',
			'secret-container',
			programs[0]!.id,
			now,
			now,
		);
		insert.run('hash-stale', '', '', '', 'secret-stale-id', now, now - 1);
		insert.run('hash-old', 'old-secret', '', '', null, 0, now - 7 * 86400 - 1);
		const report = collectDiagnosticProcesses(db, createDiagnosticAliases(), now);
		expect(report.total).toBe(2);
		expect(report.truncated).toBe(false);
		expect(report.items[0]).toMatchObject({
			id: 'process-1',
			recognition: 'recognized',
			program_id: programs[0]!.id,
			captured: { process: true, command_line: true, container_name: true, cgroup_path: false },
		});
		expect(report.items[1]).toMatchObject({ recognition: 'stale', program_id: null });
		expect(JSON.stringify(report)).not.toContain('secret');
		db.close();
	});

	test('reports only presence for the parent and real UID, including UID zero', () => {
		const db = openMemoryDb();
		const insert = db.prepare(`INSERT INTO attribution_identities
				(identity_hash, parent_process, user_id, first_seen, last_seen) VALUES (?,?,?,?,?)`);
		insert.run('a', 'private-parent', 0, now, now);
		insert.run('b', 'private-parent', 987654, now - 1, now - 1);
		insert.run('c', '', null, now - 2, now - 2);
		const report = collectDiagnosticProcesses(db, createDiagnosticAliases(), now);
		expect(report.items.map(({ captured: c }) => [c.parent_process, c.user_id])).toEqual([
			[true, true],
			[true, true],
			[false, false],
		]);
		expect(JSON.stringify(report)).not.toMatch(/private-parent|987654/);
		db.close();
	});

	test('bounds the output and reports truncation', () => {
		const db = openMemoryDb();
		const insert = db.prepare(
			'INSERT INTO attribution_identities (identity_hash, first_seen, last_seen) VALUES (?, ?, ?)',
		);
		for (let i = 0; i < 501; i++) insert.run(`hash-${i}`, now, now);
		const report = collectDiagnosticProcesses(db, createDiagnosticAliases(), now);
		expect(report.total).toBe(501);
		expect(report.items).toHaveLength(500);
		expect(report.truncated).toBe(true);
		db.close();
	});
});
