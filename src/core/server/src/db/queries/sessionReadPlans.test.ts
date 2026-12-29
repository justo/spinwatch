import { expect, spyOn, test } from 'bun:test';
import { rematchIdentities } from '../../poller/attribution/knowledge/backfill';
import { standbyLossReason } from '../../poller/alerts/rules/driveNeverSleeps';
import { insertState, openMemoryDb, registerDisk } from '../index';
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
		if (/io_sessions|disk_states|io_rollup_hourly/.test(sql)) {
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

test.each<[string, (db: DB) => unknown]>([
	['one process', db => getIdentityDetail(db, 1)],
	['a process group', db => getProcessGroupDetail(db, 'reader-app')],
])('%s finds its hourly IO by index alone', (_, read) => {
	const db = seeded();
	const plan = plansOf(db, () => read(db)).join('\n');
	expect(plan).toContain('SEARCH io_rollup_hourly USING COVERING INDEX idx_io_rollup_identity (identity_id=?');
	expect(plan).not.toContain('SCAN io_rollup_hourly');
});

test('awake I/O reads only the window, and each drive’s one state before it', () => {
	const db = seeded();
	const plan = plansOf(db, () => observedPoolIo(db, 'tank', pooled));
	expect(plan).toContain('MATERIALIZE starting_states');
	expect(plan).toContain('SEARCH s USING INTEGER PRIMARY KEY (rowid=?)');
	expect(plan).toContain('SEARCH s USING INDEX idx_io_sessions_physical_pool_end (pool=? AND ended_at>?)');
});

test('a drive’s last sleep is found without walking its history', () => {
	const db = seeded();
	const disk = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
	insertState(db, '/dev/sda', 'IDLE_A', 'spinning', 1000);
	const plan = plansOf(db, () => expect(standbyLossReason(db, disk, 2000)).toBe('never_slept'));
	expect(plan).toContain('SEARCH disk_states USING COVERING INDEX idx_disk_states_sleep (disk_id=?)');
});
