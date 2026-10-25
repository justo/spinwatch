import { describe, expect, test } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
import type { AlertContext } from '../types';
import { type AtimeFact, datasetAtimeRule, observeAtime, readAtimeFacts } from './datasetAtime';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
type Db = ReturnType<typeof openMemoryDb>;

function fact(dataset: string, o: Partial<AtimeFact> = {}): AtimeFact {
	return { dataset, atime: 'on', atime_source: 'local', relatime: 'off', relatime_source: 'local', ...o };
}

function ctx(db: Db, facts?: AtimeFact[], extra: Record<string, string> = {}): AlertContext {
	const config: Record<string, string> = { probe_last_contact: String(NOW - 10), ...extra };
	if (facts) config.dataset_atime = JSON.stringify(facts);
	return { db, config, now: NOW };
}

function monitor(db: Db, pool: string) {
	registerDisk(db, { device: `/dev/${pool}0`, pool, serial: `${pool}-serial` });
}

function wake(
	db: Db,
	o: { pool: string; dataset: string; reads: number; writes: number; at?: number; source?: string },
) {
	const at = o.at ?? NOW - 3600;
	const id = Number(
		db.prepare('INSERT INTO wake_events (woken_at, pool) VALUES (?, ?)').run(at, o.pool).lastInsertRowid,
	);
	db.prepare(`
    INSERT INTO wake_attributions (wake_event_id, process_name, pool, write_count, read_count, first_event_at,
                                   last_event_at, source, dataset, is_primary)
    VALUES (?, 'plex', ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(id, o.pool, o.writes, o.reads, at - 5, at - 1, o.source ?? 'file', o.dataset);
}

function session(db: Db, o: { pool: string; dataset: string; reads: number; writes: number }) {
	db.prepare(`
    INSERT INTO io_sessions (process_name, pool, dataset, started_at, ended_at, read_count, write_count, open)
    VALUES ('scanner', ?, ?, ?, ?, ?, ?, 0)
  `).run(o.pool, o.dataset, NOW - 7200, NOW - 3600, o.reads, o.writes);
}

describe('datasetAtimeRule', () => {
	test('atime on with a read-driven wake raises, keyed on the dataset', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0 });
		const drafts = datasetAtimeRule.evaluate(ctx(db, [fact('tank/media')]));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({ key: 'tank/media', severity: 'warn', pool: 'tank' });
		expect(drafts[0]!.title).toBe('atime is on for tank/media');
		expect(drafts[0]!.detail).toContain('1 wake of tank began with reads on tank/media');
		expect(drafts[0]!.detail).toContain('relatime is off');
		expect(drafts[0]!.detail).toContain('set on tank/media itself');
	});

	test('configuration alone raises nothing: atime on with no read evidence is silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 1, writes: 30 });
		expect(datasetAtimeRule.evaluate(ctx(db, [fact('tank/media')]))).toEqual([]);
	});

	test('read evidence on an atime=off dataset is silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0 });
		expect(datasetAtimeRule.evaluate(ctx(db, [fact('tank/media', { atime: 'off' })]))).toEqual([]);
	});

	test('a read-dominated session counts as evidence too', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		session(db, { pool: 'tank', dataset: 'tank/media', reads: 900, writes: 10 });
		const [d] = datasetAtimeRule.evaluate(ctx(db, [fact('tank/media')]));
		expect(d!.detail).toContain('1 IO session on tank/media was mostly reads');
	});

	test('relatime on downgrades to info and says why', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0 });
		const [d] = datasetAtimeRule.evaluate(ctx(db, [fact('tank/media', { relatime: 'on' })]));
		expect(d!.severity).toBe('info');
		expect(d!.detail).toContain('at most once a day');
	});

	test('inherited atime names the dataset to change', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media/films', reads: 40, writes: 0 });
		const [d] = datasetAtimeRule.evaluate(
			ctx(db, [fact('tank/media/films', { atime_source: 'inherited', atime_inherited_from: 'tank/media' })]),
		);
		expect(d!.detail).toContain('inherited from tank/media');
		expect(d!.context).toMatchObject({ atime_source: 'inherited', atime_inherited_from: 'tank/media' });
	});

	test('evidence older than the window does not count', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0, at: NOW - 8 * DAY });
		expect(datasetAtimeRule.evaluate(ctx(db, [fact('tank/media')]))).toEqual([]);
	});

	test('a non-file primary (txg flush) is not a read-driven wake', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0, source: 'txg' });
		expect(datasetAtimeRule.evaluate(ctx(db, [fact('tank/media')]))).toEqual([]);
	});

	test('an unmonitored (SSD) pool is ignored', () => {
		const db = openMemoryDb();
		wake(db, { pool: 'fast', dataset: 'fast/media', reads: 40, writes: 0 });
		expect(datasetAtimeRule.evaluate(ctx(db, [fact('fast/media')]))).toEqual([]);
	});

	test('a pool hosting the system dataset stands aside', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0 });
		const placement = JSON.stringify([{ kind: 'system_dataset', pool: 'tank', dataset: 'tank/.system' }]);
		const c = ctx(db, [fact('tank/media')], { pool_placement: placement });
		expect(datasetAtimeRule.evaluate(c)).toEqual([]);
		expect(observeAtime(c).datasets[0]!.standsAside).toBe(true);
	});

	test('stale probe contact is silent', () => {
		const db = openMemoryDb();
		monitor(db, 'tank');
		wake(db, { pool: 'tank', dataset: 'tank/media', reads: 40, writes: 0 });
		const c = ctx(db, [fact('tank/media')], { probe_last_contact: String(NOW - DAY) });
		expect(datasetAtimeRule.evaluate(c)).toEqual([]);
	});

	test('no report is distinguishable from a report naming nothing', () => {
		const db = openMemoryDb();
		expect(observeAtime(ctx(db)).reported).toBe(false);
		expect(observeAtime(ctx(db, [])).reported).toBe(true);
		expect(readAtimeFacts('not json')).toBeNull();
		expect(readAtimeFacts(JSON.stringify([{ dataset: 'x' }]))).toEqual([]);
	});
});
