import { expect, spyOn, test } from 'bun:test';
import { rematchIdentities } from '../../poller/attribution/knowledge/backfill';
import { openMemoryDb } from '../index';
import { observedPoolIo } from './captureSpans';
import {
	getIdentityDetail,
	getIdentityEvents,
	getProcessGroupDetail,
	getProcessGroupEvents,
	listProcessGroups,
} from './identities';
import { queryIoSessions, queryWakeOnlyAttributions } from './timeline';

type DB = ReturnType<typeof openMemoryDb>;

function seeded(): DB {
	const db = openMemoryDb();
	db.exec(`INSERT INTO attribution_identities (id, identity_hash, raw_process, known_cause, first_seen, last_seen)
		VALUES (1, 'a', 'reader-app', 'samba-smbd', 1, 1)`);
	return db;
}

// The plan of every statement `read` prepares.
function plansOf(db: DB, read: () => unknown): string[] {
	const details: string[] = [];
	const prepare = db.prepare.bind(db);
	const explained = (sql: string) => {
		if (sql.includes('io_sessions') || sql.includes('disk_states')) {
			const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
			details.push(...plan.map(p => p.detail));
		}
		return prepare(sql);
	};
	const spies = [
		spyOn(db, 'prepare').mockImplementation(explained as typeof db.prepare),
		spyOn(db, 'query').mockImplementation(explained as typeof db.query),
	];
	try {
		read();
	} finally {
		for (const s of spies) s.mockRestore();
	}
	return details;
}

const pooled = { pool: 'tank', from: 1000, to: 2000 };

test.each<[string, (db: DB) => unknown, string[]]>([
	['the Processes list', db => listProcessGroups(db), []],
	['one process group', db => getProcessGroupDetail(db, 'reader-app'), ['identity']],
	['a group’s events', db => getProcessGroupEvents(db, 'reader-app', 50), ['identity']],
	['one identity', db => getIdentityDetail(db, 1), ['identity']],
	['an identity’s events', db => getIdentityEvents(db, 1, 50), ['identity']],
	['a knowledge re-match', db => rematchIdentities(db, { trigger: 'manual', now: 1 }), ['identity']],
	['one pool’s Timeline sessions', db => queryIoSessions(db, pooled), ['identity', 'pool']],
	['one pool’s standalone wakes', db => queryWakeOnlyAttributions(db, pooled), ['identity']],
])('%s never walks physical runs', (_, read, indexes) => {
	const db = seeded();
	const plan = plansOf(db, () => read(db)).join('\n');
	const used = [...new Set(plan.match(/idx_io_sessions_\w+/g))].sort();
	expect(used).toEqual(indexes.map(name => `idx_io_sessions_logical_${name}`));
	expect(plan).not.toMatch(/SCAN (io_sessions|s|other)\b/);
});

test('awake I/O reads only the window, and each drive’s one state before it', () => {
	const db = seeded();
	const plan = plansOf(db, () => observedPoolIo(db, 'tank', pooled));
	expect(plan).toContain('MATERIALIZE starting_states');
	expect(plan).toContain('SEARCH s USING INTEGER PRIMARY KEY (rowid=?)');
	expect(plan).toContain('SEARCH s USING INDEX idx_io_sessions_physical_pool_end (pool=? AND ended_at>?)');
});
