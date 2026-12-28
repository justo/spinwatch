import { expect, test } from 'bun:test';
import { buildSleepInspection } from '../../inspection';
import { insertState, openMemoryDb, registerDisk } from '..';
import { captureCoverage, captureLoss, observedPoolIo, pruneCaptureSpans, recordCaptureDrain } from './captureSpans';
import { setPoolMonitored } from './poolMonitoring';

const S = 1_000;
const window = { from: 0, to: 200 };

function awakeTank(db: ReturnType<typeof openMemoryDb>, at: number): void {
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, at - 10);
	insertState(db, '/dev/sda', 'ACTIVE', 'spinning', at, at * S);
	db.run('UPDATE disks SET last_seen_at = 100000');
}

const physical = (db: ReturnType<typeof openMemoryDb>) =>
	db.prepare(
		"INSERT INTO io_sessions (pool, process_name, container_name, started_at, ended_at, read_count, write_count, capture_kind, open) VALUES ('tank', ?, ?, ?, ?, ?, ?, 'ebpf_io', 0)",
	);

test('contiguous drains extend each pool’s span and interruptions leave holes', () => {
	const db = openMemoryDb();
	recordCaptureDrain(db, ['tank'], 100, 110, []);
	recordCaptureDrain(db, ['tank', 'pool2'], 110, 120, []);
	recordCaptureDrain(db, ['tank'], 140, 150, []);
	expect(captureCoverage(db, 'tank', window).reads).toEqual([
		{ from: 100, to: 120 },
		{ from: 140, to: 150 },
	]);
	expect(captureCoverage(db, 'pool2', window).writers).toEqual([{ from: 110, to: 120 }]);
});

test('a writer-only gap leaves read and activity coverage in place', () => {
	const db = openMemoryDb();
	const inactive = { from_ms: 100 * S, to_ms: 120 * S, stream: 'txg_writers', reason: 'inactive' as const };
	recordCaptureDrain(db, ['tank'], 100, 120, [inactive]);
	const coverage = captureCoverage(db, 'tank', window);
	expect(coverage.writers).toEqual([]);
	expect(coverage.reads).toEqual([{ from: 100, to: 120 }]);
	expect(coverage.activity).toEqual([{ from: 100, to: 120 }]);
});

test('a sync gap removes writer coverage, a pool-scoped gap only that pool’s, an unscoped gap every stream', () => {
	const db = openMemoryDb();
	recordCaptureDrain(db, ['tank', 'pool2'], 100, 130, [
		{ from_ms: 102 * S, to_ms: 103 * S, stream: 'txg_syncs' },
		{ from_ms: 110 * S, to_ms: 111 * S, stream: 'disk_reads', pool: 'pool2' },
		{ from_ms: 120 * S, to_ms: 120 * S + 500, stream: 'collector' },
		{ from_ms: 125 * S, to_ms: 126 * S, stream: 'execs' },
	]);
	const tank = captureCoverage(db, 'tank', window);
	expect(tank.writers).toEqual([
		{ from: 100, to: 102 },
		{ from: 104, to: 120 },
		{ from: 121, to: 130 },
	]);
	expect(tank.reads).toEqual([
		{ from: 100, to: 120 },
		{ from: 121, to: 130 },
	]);
	expect(captureCoverage(db, 'pool2', window).reads).toEqual([
		{ from: 100, to: 110 },
		{ from: 112, to: 120 },
		{ from: 121, to: 130 },
	]);
});

test('a later drain can report loss in an interval already written', () => {
	const db = openMemoryDb();
	recordCaptureDrain(db, ['tank'], 100, 110, []);
	recordCaptureDrain(db, ['tank'], 120, 120, [{ from_ms: 104 * S, to_ms: 105 * S + 500, stream: 'disk_reads' }]);
	expect(captureCoverage(db, 'tank', window).reads).toEqual([
		{ from: 100, to: 104 },
		{ from: 106, to: 110 },
	]);
	expect(captureCoverage(db, 'tank', window).writers).toEqual([{ from: 100, to: 110 }]);
});

test('loss only includes intervals that were being watched and unions repeated gaps', () => {
	const db = openMemoryDb();
	const gaps = [
		{ from_ms: 90 * S, to_ms: 139 * S, stream: 'disk_reads' },
		{ from_ms: 104 * S, to_ms: 106 * S, stream: 'txg_writers' },
		{ from_ms: 100 * S, to_ms: 110 * S, stream: 'txg_writers', reason: 'inactive' as const },
	];
	recordCaptureDrain(db, ['tank'], 100, 110, gaps);
	recordCaptureDrain(db, ['tank'], 120, 120, gaps);
	recordCaptureDrain(db, ['tank'], 125, 145, gaps);
	expect(captureLoss(db, 'tank', window)).toEqual({
		activity: [],
		reads: [
			{ from: 100, to: 110 },
			{ from: 125, to: 140 },
		],
		writers: [],
	});
	pruneCaptureSpans(db, 120);
	expect(captureLoss(db, 'tank', window).reads).toEqual([{ from: 125, to: 140 }]);
	db.close();
});

test('replaying a retention loss keeps one warning interval per affected stream and pool', () => {
	const db = openMemoryDb();
	recordCaptureDrain(db, ['tank', 'pool2'], 100, 110, []);
	const loss = { from: 110, to: 114, pools: ['tank'] };
	recordCaptureDrain(db, ['tank', 'pool2'], 114, 120, [], { retentionLosses: [loss] });
	recordCaptureDrain(db, ['tank', 'pool2'], 120, 130, [], { retentionLosses: [loss] });
	expect(db.query('SELECT COUNT(*) AS count FROM capture_loss_spans').get()).toEqual({ count: 2 });
	expect(captureLoss(db, 'tank', window)).toEqual({
		activity: [{ from: 110, to: 114 }],
		reads: [{ from: 110, to: 114 }],
		writers: [],
	});
	expect(captureLoss(db, 'pool2', window)).toEqual({ activity: [], reads: [], writers: [] });
	expect(captureCoverage(db, 'tank', window).activity).toEqual([
		{ from: 100, to: 110 },
		{ from: 114, to: 130 },
	]);
	db.close();
});

test('resuming pool monitoring does not backfill watched time or loss', () => {
	const db = openMemoryDb();
	recordCaptureDrain(db, ['tank'], 100, 110, []);
	setPoolMonitored(db, 'tank', false, 111);
	setPoolMonitored(db, 'tank', true, 115);
	recordCaptureDrain(
		db,
		['tank', 'pool2'],
		114,
		120,
		[{ from_ms: 114 * S, to_ms: 117 * S - 1, pool: 'tank', reason: 'inactive' }],
		{ retentionLosses: [{ from: 110, to: 114, pools: ['tank'] }] },
	);
	expect(captureCoverage(db, 'tank', window).reads).toEqual([
		{ from: 100, to: 110 },
		{ from: 117, to: 120 },
	]);
	expect(captureCoverage(db, 'pool2', window).reads).toEqual([{ from: 114, to: 120 }]);
	expect(captureLoss(db, 'tank', window).reads).toEqual([]);
	db.close();
});

test('a named read survives a writer-only gap and Sleep Inspection shows it', () => {
	const db = openMemoryDb();
	const now = 10_000;
	awakeTank(db, now - 600);
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(now - 3600, now);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(now - 3600, now);
	db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(now - 10));
	recordCaptureDrain(db, ['tank'], now - 300, now, [
		{ from_ms: (now - 300) * S, to_ms: now * S, stream: 'txg_writers', reason: 'inactive' },
	]);
	physical(db).run('reader', '', now - 100, now - 98, 3, 0);
	physical(db).run('writer', '', now - 100, now - 98, 0, 3);
	expect(observedPoolIo(db, 'tank', { from: now - 3600, to: now })).toEqual([
		{ name: 'reader', isContainer: false, seconds: 3 },
	]);
	const check = buildSleepInspection(db, new Map(), now).pools[0]!.checks.find(c => c.id === 'io_awake')!;
	expect(check.summary).not.toContain('No eBPF');
	expect(check.facts).toContainEqual({ label: 'reader', value: '3 s' });
	expect(check.facts).toContainEqual({ label: 'Writer capture', value: '0 s of 12 h' });
});

test('counts observed seconds inside coverage, unioned and keyed by identity kind', () => {
	const db = openMemoryDb();
	awakeTank(db, 90);
	recordCaptureDrain(db, ['tank'], 100, 110, [{ from_ms: 105 * S, to_ms: 105 * S, stream: 'disk_reads' }]);
	const insert = physical(db);
	insert.run('writer', '', 99, 104, 6, 0);
	insert.run('writer', '', 104, 107, 4, 0);
	insert.run('writer', '', 109, 111, 3, 0);
	insert.run('writer', 'writer', 100, 101, 2, 0);
	db.prepare(
		"INSERT INTO io_sessions (pool, process_name, started_at, ended_at, capture_kind, open) VALUES ('tank', 'writer', 100, 109, 'ebpf_activity', 0)",
	).run();
	expect(observedPoolIo(db, 'tank', { from: 101, to: 110 })).toEqual([
		{ name: 'writer', isContainer: false, seconds: 7 },
		{ name: 'writer', isContainer: true, seconds: 1 },
	]);
});

test('a mount gap affects only target activity and enabled writers', () => {
	const db = openMemoryDb();
	recordCaptureDrain(
		db,
		['tank', 'pool2'],
		100,
		120,
		['activity', 'txg_writers'].map(stream => ({ pool: 'tank', stream, from_ms: 105 * S, to_ms: 106 * S })),
	);
	const gap = [{ from: 105, to: 107 }];
	expect(captureLoss(db, 'tank', window)).toEqual({ activity: gap, writers: gap, reads: [] });
	expect(captureLoss(db, 'pool2', window)).toEqual({ activity: [], writers: [], reads: [] });
	db.close();
});

test('internal workers stay in the physical record without ranking as workloads', () => {
	const db = openMemoryDb();
	awakeTank(db, 90);
	recordCaptureDrain(db, ['tank'], 100, 110, []);
	for (const name of ['z_rd_int', 'txg_sync', 'nfsd']) {
		physical(db).run(name, '', 101, 104, 4, 0);
		db.run(
			"INSERT INTO attribution_identities(identity_hash,raw_process,process,parent_process,first_seen,last_seen) VALUES (?,?,?,'kthreadd',101,104)",
			[name, name, name],
		);
		db.run('UPDATE io_sessions SET identity_id=last_insert_rowid() WHERE process_name=?', [name]);
	}
	expect(observedPoolIo(db, 'tank', window)).toEqual([{ name: 'nfsd', isContainer: false, seconds: 4 }]);
	expect(db.query('SELECT count(*) AS n FROM io_sessions').get()).toEqual({ n: 3 });
	db.close();
});
