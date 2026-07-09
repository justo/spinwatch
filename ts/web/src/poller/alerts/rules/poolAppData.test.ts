import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
import type { AlertContext } from '../types';
import { poolAppDataRule } from './poolAppData';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

// Make `pool` monitored by giving it a rotational member.
function monitor(db: ReturnType<typeof openMemoryDb>, pool: string, device = `/dev/${pool}0`): void {
	registerDisk(db, { device, pool, serial: `${pool}-serial` });
}

function session(
	db: ReturnType<typeof openMemoryDb>,
	o: { pool: string; process: string; container?: string; from: number; to: number },
): void {
	db.prepare(`
    INSERT INTO io_sessions (process_name, container_id, container_name, pool, started_at, ended_at, open)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `).run(o.process, o.container ? 'cid' : '', o.container ?? '', o.pool, o.from, o.to);
}

describe('poolAppDataRule', () => {
	test('raises when one container holds near-continuous IO across the window', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW - 1000 });

		const drafts = poolAppDataRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('tank:myapp');
		expect(drafts[0]!.title).toBe('myapp is keeping tank awake');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('ignores a non-monitored (SSD) pool even under continuous IO', () => {
		const db = openMemoryDb();
		// `orpheus` is an all-flash pool: sampled by io_sessions, but no rotational
		// member, so not monitored — this is the bug the gating fixes.
		session(db, { pool: 'orpheus', process: 'dockerd', from: NOW - 13 * H, to: NOW });
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('unions split sessions rather than double-counting overlap', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 12 * H, to: NOW - 6 * H });
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 6 * H - 600, to: NOW - H });
		expect(poolAppDataRule.evaluate(ctx(db))).toHaveLength(1);
	});

	test('intermittent IO stays silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 4 * H, to: NOW - 2 * H });
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('no io_sessions (sampler off) → silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		expect(poolAppDataRule.evaluate(ctx(db))).toEqual([]);
	});

	test('falls back to the process name outside containers', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'rsync', from: NOW - 13 * H, to: NOW });
		const drafts = poolAppDataRule.evaluate(ctx(db));
		expect(drafts[0]!.key).toBe('tank:rsync');
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', process: 'node', container: 'myapp', from: NOW - 13 * H, to: NOW });
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(poolAppDataRule.evaluate(stale)).toEqual([]);
	});
});
