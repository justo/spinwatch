import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flushIoSessions, insertState, openDb, openMemoryDb, pruneIoSessions, registerDisk } from '../db';
import { forgetIdentityIds } from '../db/identities';
import { importDatabase } from '../db/maintenance';
import { queryIoSessions } from '../db/queries/timeline';
import { observedPoolIo, recordCaptureDrain } from '../db/queries/captureSpans';
import { getIdentityDetail } from '../db/queries/identities';
import { buildCaptureGroups, CaptureSessions, physicalSessions } from './capture-sessions';
import type { IoCaptureResult, IoCaptureRow, ProbeClient } from './probe-client';
import { SessionTable } from './sessions';
import { startSampler } from './sampler';
import { maintenanceRoutes } from '../routes/api/maintenance';

const row = (kind: IoCaptureRow['kind'], second: number, extras: Partial<IoCaptureRow> = {}): IoCaptureRow => ({
	kind,
	pool: 'tank',
	first_ms: second * 1_000 + 100,
	last_ms: second * 1_000 + 900,
	proc: { pid: 1, start: '800', comm: 'reader' },
	...extras,
});
const feed = (rows: IoCaptureRow[], through = 110): IoCaptureResult => ({
	rows,
	next_seq: 50,
	dropped: 0,
	gaps: [],
	from_ms: 90_000,
	through_ms: through * 1_000,
});

test('activity unions occupied endpoint seconds across datasets and process lifetimes', () => {
	const table = new SessionTable(120);
	const rows = [
		row('activity', 100, { op: 'read', dataset: 'tank/one', last_ms: 102_500, count: 7 }),
		row('activity', 100, { op: 'read', dataset: 'tank/two', proc: { pid: 2, start: '900', comm: 'reader' } }),
		row('activity', 102, { op: 'write', dataset: 'tank/two' }),
	];
	const groups = buildCaptureGroups(rows, []);
	expect(groups).toHaveLength(1);
	expect(groups[0]?.seconds).toEqual(new Set([100, 102]));
	expect(table.ingest(groups, 103, 102)[0]).toMatchObject({
		read_count: 8,
		write_count: 1,
		active_seconds: 2,
		capture_kind: 'ebpf_activity',
		dataset: null,
	});
	expect(table.ingest(buildCaptureGroups([row('activity', 102, { op: 'read' })], []), 104, 103)[0]).toMatchObject({
		active_seconds: 2,
		read_count: 9,
	});
});

test('continuous dataset details survive flush retries and expire with their session', async () => {
	const db = openMemoryDb();
	try {
		const table = new SessionTable(2 * 86_400);
		const groups = buildCaptureGroups([row('activity', 100, { op: 'read', dataset: 'tank/one' })], []);
		const current = table.ingest(groups, 101);
		expect(() =>
			flushIoSessions(db, current, () => {
				throw new Error('coverage write failed');
			}),
		).toThrow('coverage write failed');
		expect(current[0]?.id).toBeNull();
		expect(db.query('SELECT dataset FROM io_session_datasets').all()).toEqual([]);
		flushIoSessions(db, current);
		const { identity_id: identityId } = db
			.query<{ identity_id: number }, []>('SELECT identity_id FROM io_sessions')
			.get()!;
		expect(getIdentityDetail(db, identityId)?.datasets).toEqual(['tank/one']);
		expect(db.query('SELECT dataset FROM io_sessions').get()).toEqual({ dataset: 'tank/one' });
		const second = buildCaptureGroups([row('activity', 100, { op: 'write', dataset: 'tank/two' })], []);
		flushIoSessions(db, table.ingest(second, 102));
		expect(getIdentityDetail(db, identityId)?.datasets).toEqual(['tank/one', 'tank/two']);
		expect(db.query('SELECT dataset FROM io_sessions').get()).toEqual({ dataset: null });
		expect(await pruneIoSessions(db, 1, 86_400 + 102)).toBe(0);

		const resumedAt = 86_400 + 200;
		const next = buildCaptureGroups(
			[
				row('activity', resumedAt, { op: 'read', dataset: 'tank/two' }),
				row('activity', resumedAt + 1, { op: 'read', dataset: 'tank/hidden' }),
			],
			[gap(resumedAt + 1, 'activity')],
		);
		flushIoSessions(db, table.ingest(next, resumedAt + 2));
		expect(getIdentityDetail(db, identityId)?.datasets).toEqual(['tank/two', 'tank/one']);
		expect(db.query('SELECT read_count, write_count, active_seconds FROM io_sessions').all()).toEqual([
			{ read_count: 2, write_count: 1, active_seconds: 2 },
		]);
		flushIoSessions(db, table.finalizeAll());
		expect(await pruneIoSessions(db, 1, resumedAt + 86_400 + 1)).toBe(1);
		expect(getIdentityDetail(db, identityId)?.datasets).toEqual([]);
		expect(db.query('SELECT dataset FROM io_session_datasets').all()).toEqual([]);
	} finally {
		db.close();
	}
});

test('the same command under two cgroups stays two actors, each keeping its own cgroup', () => {
	const proc = (pid: number, cgroup_path: string) => ({
		pid,
		start: '800',
		comm: 'cron',
		cmdline: '/usr/sbin/cron -f',
		cgroup_path,
	});
	const groups = buildCaptureGroups(
		[
			row('activity', 100, { op: 'read', proc: proc(1, '/system.slice/cron.service') }),
			row('activity', 101, { op: 'read', proc: proc(2, '/system.slice/backup.service') }),
			row('activity', 102, { op: 'read', proc: proc(3, '/../system.slice/cron.service') }),
		],
		[],
	);
	expect(groups.map(g => ({ cgroup: g.identity.cgroupPath, cause: g.knownCause, seconds: [...g.seconds!] }))).toEqual([
		{ cgroup: '/system.slice/cron.service', cause: 'cron', seconds: [100, 102] },
		{ cgroup: '/system.slice/backup.service', cause: null, seconds: [101] },
	]);
});

test('joins verified writers across drains at sync time, retaining only physical I/O for awake overlap', async () => {
	const capture = new CaptureSessions();
	let written = false;
	const probe = {
		zfsTxgs: async () => [
			{ pool: 'pool2', txg: 41, nwritten: 512 },
			{ pool: 'tank', txg: 42, nwritten: 512 },
			...(written ? [{ pool: 'tank', txg: 41, nwritten: 512 }] : []),
		],
	} as unknown as ProbeClient;
	const ingest = (rows: IoCaptureRow[]) => capture.ingest(feed(rows), probe, new AbortController().signal, () => {});
	expect(
		await ingest([
			row('txg_writer', 103, { txg: 41, verified: true }),
			row('txg_writer', 104, { txg: 41, verified: false, proc: { pid: 2, start: '18', comm: 'unverified' } }),
		]),
	).toEqual([]);
	expect(await ingest([row('txg_sync', 108, { txg: 41 })])).toEqual([]);
	written = true;
	expect(await ingest([])).toMatchObject([
		{ started_at: 108, ended_at: 108, capture_kind: 'ebpf_io', process_name: 'reader' },
	]);
	expect(await ingest([])).toEqual([]);
});

const gap = (second: number, stream?: string) => ({
	from_ms: second * 1_000,
	to_ms: second * 1_000 + 999,
	...(stream ? { stream } : {}),
});

test('activity seconds drop only under an activity or unscoped gap', () => {
	const seconds = (gaps: IoCaptureResult['gaps']) =>
		buildCaptureGroups([row('activity', 100, { op: 'read', last_ms: 101_500 })], gaps)[0]?.seconds;
	for (const stream of ['disk_reads', 'txg_syncs', 'execs', 'txg_writers', 'bytes']) {
		expect(seconds([gap(100, stream)])).toEqual(new Set([100, 101]));
	}
	for (const stream of ['activity', undefined, 'future_stream']) {
		expect(seconds([gap(100, stream)])).toEqual(new Set([101]));
	}
});

test.each(['activity', 'disk_read'] as const)('a pool exclusion trims %s seconds only for that pool', kind => {
	const readings = ['tank', 'pool2'].map(pool => row(kind, 100, { pool, op: 'read', last_ms: 101_500 }));
	const groups = buildCaptureGroups(readings, [{ ...gap(100), pool: 'pool2', reason: 'inactive' }]);
	expect(groups.map(g => [g.pool, [...g.seconds]])).toEqual([
		['tank', [100, 101]],
		['pool2', [101]],
	]);
});

test('physical sessions take each gap at the stream and time it was observed', async () => {
	const probe = { zfsTxgs: async () => [{ pool: 'tank', txg: 41, nwritten: 512 }] } as unknown as ProbeClient;
	const ingest = (gaps: IoCaptureResult['gaps']) =>
		new CaptureSessions().ingest(
			{
				...feed([
					row('disk_read', 101, { proc: { pid: 3, start: '9', comm: 'miss' } }),
					row('txg_writer', 103, { txg: 41, verified: true, proc: { pid: 2, start: '9', comm: 'writer' } }),
					row('txg_sync', 108, { txg: 41 }),
				]),
				gaps,
			},
			probe,
			new AbortController().signal,
			() => {},
		);
	const names = async (gaps: IoCaptureResult['gaps']) =>
		(await ingest(gaps)).map(s => [s.process_name, s.started_at]).sort();
	const all = [
		['miss', 101],
		['writer', 108],
	];
	expect(await names([])).toEqual(all);
	for (const stream of ['activity', 'execs', 'bytes']) {
		expect(await names([gap(101, stream), gap(103, stream), gap(108, stream)])).toEqual(all);
	}
	expect(await names([gap(108, 'txg_writers'), gap(108, 'disk_reads')])).toEqual(all);
	expect(await names([gap(101, 'disk_reads')])).toEqual([['writer', 108]]);
	expect(await names([gap(103, 'txg_writers')])).toEqual(all);
	expect(await names([gap(103, 'txg_syncs')])).toEqual(all);
	expect(await names([gap(108, 'txg_syncs')])).toEqual([['miss', 101]]);
	expect(await names([gap(103)])).toEqual(all);
	expect(await names([gap(108, 'future_stream')])).toEqual([['miss', 101]]);
	expect(await names([gap(101), gap(103)])).toEqual([['writer', 108]]);
});

test('a gap reported by a later drain still withholds a writer waiting for its txg sample', async () => {
	const credited = async (gaps: IoCaptureResult['gaps']) => {
		let sampled = false;
		const probe = {
			zfsTxgs: async () => (sampled ? [{ pool: 'tank', txg: 41, nwritten: 512 }] : []),
		} as unknown as ProbeClient;
		const capture = new CaptureSessions();
		const signal = new AbortController().signal;
		await capture.ingest(
			feed([row('txg_writer', 103, { txg: 41, verified: true }), row('txg_sync', 108, { txg: 41 })]),
			probe,
			signal,
			() => {},
		);
		sampled = true;
		return (await capture.ingest({ ...feed([]), gaps }, probe, signal, () => {})).length;
	};
	expect(await credited([])).toBe(1);
	expect(await credited([gap(103, 'activity')])).toBe(1);
	expect(await credited([gap(103, 'txg_writers')])).toBe(1);
	expect(await credited([gap(103)])).toBe(1);
	expect(await credited([gap(108, 'txg_syncs')])).toBe(0);
	expect(await credited([gap(108)])).toBe(0);
});

test.each(['same drain', 'later drain'])('a pool exclusion in the %s withholds only its TXG sync', async timing => {
	const capture = new CaptureSessions();
	const rows = ['tank', 'pool2'].flatMap(pool => [
		row('txg_writer', 103, { pool, txg: 41, verified: true }),
		row('txg_sync', 108, { pool, txg: 41 }),
	]);
	let sampled = timing === 'same drain';
	const probe = {
		zfsTxgs: async (_at: number, _window: number, pool: string) => (sampled ? [{ pool, txg: 41, nwritten: 512 }] : []),
	} as unknown as ProbeClient;
	const signal = new AbortController().signal;
	if (!sampled) {
		expect(await capture.ingest(feed(rows), probe, signal, () => {})).toEqual([]);
		sampled = true;
	}
	const gaps = [{ ...gap(108), pool: 'pool2', reason: 'inactive' as const }];
	const sessions = await capture.ingest(
		{ ...feed(timing === 'same drain' ? rows : []), gaps },
		probe,
		signal,
		() => {},
	);
	expect(sessions.map(s => [s.pool, s.started_at, s.write_count])).toEqual([['tank', 108, 1]]);
});

test('keep-awake reads count only inside the pool’s observed awake span, not at the wake or after standby', () => {
	const db = openMemoryDb();
	for (const [device, awake, standby] of [
		['/dev/sda', 100, 106],
		['/dev/sdb', 102, 110],
	] as const) {
		registerDisk(db, { device, pool: 'tank' }, 90);
		insertState(db, device, 'ACTIVE', 'spinning', awake, awake * 1_000);
		insertState(db, device, 'STANDBY', 'sleep', standby, standby * 1_000);
		registerDisk(db, { device, pool: 'tank' }, 115);
	}
	const physical = [100, 101, 104, 105, 107, 110, 111].map(second => row('disk_read', second, { op: 'read' }));
	const logical = [102, 103, 105, 106].map(second =>
		row('activity', second, { op: 'read', proc: { pid: 2, start: '12', comm: 'cached' } }),
	);
	flushIoSessions(db, [
		...physicalSessions(buildCaptureGroups(physical, [])),
		...physicalSessions(buildCaptureGroups([row('disk_read', 105, { op: 'read' })], [])),
		...new SessionTable(120).ingest(buildCaptureGroups(logical, []), 111, 110),
	]);
	recordCaptureDrain(db, ['tank'], 90, 115, []);
	expect(observedPoolIo(db, 'tank', { from: 95, to: 115 })).toEqual([
		{ name: 'reader', isContainer: false, seconds: 4 },
	]);
	expect(queryIoSessions(db, { pool: 'tank', from: 95, to: 115 })).toMatchObject([
		{ process_name: 'cached', active_seconds: 4, capture_kind: 'ebpf_activity' },
	]);
	expect(db.query('SELECT process_name FROM io_rollup_hourly').all()).toEqual([{ process_name: 'cached' }]);
	db.close();
});

test('the continuous sampler resets its sessions, joins and loss baseline on cursor reset', async () => {
	const db = openMemoryDb();
	db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	const at = Math.floor(Date.now() / 1_000);
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, at - 60);
	const calls: number[] = [];
	let kstatCalls = 0;
	const probe = {
		ioDrain: async (since: number) => {
			calls.push(since);
			switch (since) {
				case 0:
					return { ...feed([], at + 1), next_seq: 10, dropped: 5 };
				case 10:
					return {
						...feed(
							[
								row('activity', at, { op: 'read', proc: { pid: 7, start: '100', comm: 'cached' } }),
								row('disk_read', at),
								row('txg_writer', at, { txg: 21, verified: true }),
							],
							at + 2,
						),
						next_seq: 14,
						dropped: 5,
					};
				case 14:
					return {
						...feed(
							[row('activity', at + 1, { op: 'read', proc: { pid: 8, start: '100', comm: 'retained-reader' } })],
							at + 3,
						),
						cursor_reset: true,
						next_seq: 16,
						dropped: 0,
					};
				default:
					return {
						...feed(
							[
								row('activity', at + 3, { op: 'read', proc: { pid: 9, start: '100', comm: 'next-reader' } }),
								row('txg_sync', at + 3, { txg: 21 }),
							],
							at + 4,
						),
						next_seq: 18,
						dropped: 1,
						gaps: [{ from_ms: (at + 3) * 1_000, to_ms: (at + 4) * 1_000, stream: 'disk_reads' }],
					};
			}
		},
		zfsTxgs: async () => {
			kstatCalls++;
			return [];
		},
	} as unknown as ProbeClient;
	const warnings: unknown[] = [];
	const log = {
		info() {},
		warn(_msg: string, data?: Record<string, unknown>) {
			warnings.push(data);
		},
		debug() {},
		error() {},
	};
	const handle = startSampler({
		db,
		probe,
		log,
		signal: new AbortController().signal,
		capturing: () => true,
	});
	try {
		const count = () => db.query('SELECT COUNT(*) AS n FROM io_sessions').get() as { n: number };
		const deadline = performance.now() + 8_000;
		while (count().n < 4 && performance.now() < deadline) await Bun.sleep(10);
		expect(calls).toEqual([0, 10, 14, 16]);
		expect(kstatCalls).toBe(0);
		expect(warnings).toContainEqual({ dropped: 1, since_last: 1 });
		expect(
			db.query('SELECT process_name, capture_kind, active_seconds, open FROM io_sessions ORDER BY process_name').all(),
		).toEqual([
			{ process_name: 'cached', capture_kind: 'ebpf_activity', active_seconds: 1, open: 0 },
			{ process_name: 'next-reader', capture_kind: 'ebpf_activity', active_seconds: 1, open: 1 },
			{ process_name: 'reader', capture_kind: 'ebpf_io', active_seconds: 1, open: 0 },
			{ process_name: 'retained-reader', capture_kind: 'ebpf_activity', active_seconds: 1, open: 1 },
		]);
		// A cursor reset loses its interval; a read gap loses only read coverage.
		const spans = db.query(
			"SELECT stream, started_at - ?1 AS 'from', last_at - ?1 AS 'to' FROM capture_spans WHERE pool = 'tank' ORDER BY stream, started_at",
		);
		expect(spans.all(at)).toEqual([
			{ stream: 'activity', from: 1, to: 2 },
			{ stream: 'activity', from: 3, to: 4 },
			{ stream: 'reads', from: 1, to: 2 },
			{ stream: 'writers', from: 1, to: 2 },
			{ stream: 'writers', from: 3, to: 4 },
		]);
	} finally {
		handle.stop();
		db.close();
	}
}, 10_000);

test('the continuous sampler does not write live sessions into a restored database', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'spinwatch-restore-'));
	const backupPath = join(dir, 'backup.db');
	const backup = openDb(backupPath);
	backup.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	flushIoSessions(backup, [
		{
			id: null,
			pool: 'tank',
			dataset: null,
			process_name: 'restored',
			container_id: '',
			container_name: '',
			started_at: 50,
			ended_at: 60,
			active_seconds: 11,
			read_count: 3,
			write_count: 0,
			sample_count: 1,
			open: false,
			capture_kind: 'ebpf_activity',
		},
	]);
	backup.close();

	const db = openMemoryDb();
	db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	const at = Math.floor(Date.now() / 1_000);
	let drains = 0;
	const probe = {
		ioDrain: async (since: number) => {
			drains++;
			if (since === 0) return { ...feed([], at), next_seq: 10 };
			return { ...feed([row('activity', at + drains, { op: 'read' })], at + drains + 1), next_seq: 10 + drains };
		},
		zfsTxgs: async () => [],
	} as unknown as ProbeClient;
	const log = { info() {}, warn() {}, debug() {}, error() {} };
	const handle = startSampler({
		db,
		probe,
		log,
		signal: new AbortController().signal,
		capturing: () => true,
	});
	const restored = () => db.query("SELECT * FROM io_sessions WHERE process_name = 'restored'").get();
	const waitFor = async (ok: () => boolean) => {
		const deadline = performance.now() + 8_000;
		while (!ok() && performance.now() < deadline) await Bun.sleep(10);
	};
	try {
		await waitFor(() => db.query('SELECT id FROM io_sessions').get() !== null);
		importDatabase(db, backupPath);
		handle.reset();
		const before = restored();
		const restoredAt = drains;
		await waitFor(() => drains >= restoredAt + 3);
		expect(restored()).toEqual(before);
		expect(db.query("SELECT process_name, open FROM io_sessions WHERE process_name = 'reader'").all()).toEqual([
			{ process_name: 'reader', open: 1 },
		]);
	} finally {
		handle.stop();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}, 10_000);

test('a drain pending across a reset never writes into the fresh database', async () => {
	const db = openMemoryDb();
	db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
	const at = Math.floor(Date.now() / 1_000);
	const stale = { pid: 9, start: '900', comm: 'stale' };
	let drains = 0;
	let release: ((result: IoCaptureResult) => void) | null = null;
	let holding = false;
	const probe = {
		ioDrain: async (since: number) => {
			drains++;
			if (since === 0) return { ...feed([], at), next_seq: 10 };
			if (holding) {
				holding = false;
				return new Promise<IoCaptureResult>(resolve => {
					release = resolve;
				});
			}
			return { ...feed([row('activity', at + drains, { op: 'read' })], at + drains + 1), next_seq: 10 + drains };
		},
		zfsTxgs: async () => [],
	} as unknown as ProbeClient;
	const log = { info() {}, warn() {}, debug() {}, error() {} };
	const handle = startSampler({
		db,
		probe,
		log,
		signal: new AbortController().signal,
		capturing: () => true,
	});
	let replacements = 0;
	let invalidatedBeforeAnyContinuation = false;
	// Hands the held drain its result inside resetDatabase, after the schema is rebuilt.
	const swapped = new Proxy(db, {
		get(target, prop) {
			if (prop === 'exec') {
				return (sql: string) => {
					const out = target.exec(sql);
					if (sql === 'PRAGMA foreign_keys = ON' && release) {
						queueMicrotask(() => {
							invalidatedBeforeAnyContinuation = replacements > 0;
						});
						release({ ...feed([row('activity', at + 50, { op: 'read', proc: stale })], at + 51), next_seq: 99 });
						release = null;
					}
					return out;
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	const app = maintenanceRoutes(swapped, () => {
		replacements++;
		// The route forgot the proxy's memo; the sampler writes through the real handle.
		forgetIdentityIds(db);
		db.run("UPDATE config SET value = '1' WHERE key = 'continuous_sample_interval_seconds'");
		handle.reset();
	});
	const waitFor = async (ok: () => boolean) => {
		const deadline = performance.now() + 8_000;
		while (!ok() && performance.now() < deadline) await Bun.sleep(5);
	};
	try {
		await waitFor(() => db.query('SELECT id FROM io_sessions').get() !== null);
		holding = true;
		await waitFor(() => release !== null);
		const res = await app.request('/maintenance/reset', {
			method: 'POST',
			headers: { 'x-spinwatch-confirm': 'reset' },
		});
		expect(res.status).toBe(200);
		expect(invalidatedBeforeAnyContinuation).toBe(true);
		const resetAt = drains;
		await waitFor(() => drains >= resetAt + 3);
		expect(db.query("SELECT id FROM io_sessions WHERE process_name = 'stale'").all()).toEqual([]);
		expect(db.query("SELECT process_name FROM io_sessions WHERE process_name = 'reader'").all()).toHaveLength(1);
	} finally {
		handle.stop();
		db.close();
	}
}, 10_000);
