import { describe, expect, test } from 'bun:test';
import { flushIoSessions, insertState, openMemoryDb, registerDisk } from '../../../db';
import { captureCoverage, observedPoolIo, recordCaptureDrain } from '../../../db/queries/captureSpans';
import { buildSleepInspection } from '../../../inspection';
import { buildCaptureGroups, CaptureSessions } from '../../capture-sessions';
import type { IoCaptureGap, IoCaptureRow, ProbeClient } from '../../probe-client';
import { SessionTable } from '../../sessions';
import type { AlertContext } from '../types';
import { busyIdentities, poolAppDataRule } from './poolAppData';

const H = 3600;
const NOW = 1_800_000_000;
const START = NOW - 12 * H;
const TICK = 10;
const TXG_SECONDS = 5;
const REPLAY_TIMEOUT = 60_000;

type Db = ReturnType<typeof openMemoryDb>;
type Workload = (second: number) => boolean;
type Off = { from: number; to: number };

const continuous: Workload = () => true;
// 20 minutes of writes every 2 hours: a sixth of the window.
const intermittent: Workload = s => (s - START) % (2 * H) < 20 * 60;

function setup(): Db {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' }, START - H);
	insertState(db, '/dev/sda', 'ACTIVE', 'spinning', START - H, (START - H) * 1000);
	db.prepare('UPDATE disks SET last_seen_at = ?').run(NOW);
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(START - H, NOW);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(START - H, NOW);
	db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(NOW - 10));
	return db;
}

const ctx = (db: Db): AlertContext => ({ db, config: { probe_last_contact: String(NOW - 10) }, now: NOW });
const isOff = (off: Off[], s: number) => off.some(o => s >= o.from && s < o.to);
const activeSeconds = (w: Workload, from: number, to: number) =>
	Array.from({ length: to - from }, (_, i) => from + i).filter(w);

const proc = { pid: 7, start: '800', comm: 'writer' };
const probe = {
	zfsTxgs: async (center: number, window: number, pool: string | null) =>
		Array.from({ length: (2 * window) / TXG_SECONDS + 2 }, (_, i) => ({
			pool: pool ?? 'tank',
			txg: Math.ceil((center - window) / TXG_SECONDS) + i - 1,
			nwritten: 4096,
		})),
} as unknown as ProbeClient;

// eBPF: logical writes every second, each committed into the open TXG, which syncs when it closes.
async function replayEbpf(db: Db, w: Workload, from = START, to = NOW, off: Off[] = [], gaps: IoCaptureGap[] = []) {
	const capture = new CaptureSessions();
	const table = new SessionTable(120);
	const signal = new AbortController().signal;
	for (let t = from; t < to; t += TICK) {
		if (isOff(off, t)) continue;
		const rows: IoCaptureRow[] = [];
		for (let s = t; s < t + TICK; s++) {
			const at = { first_ms: s * 1000 + 100, last_ms: s * 1000 + 900, pool: 'tank', proc };
			if (w(s)) {
				rows.push({ ...at, kind: 'activity', op: 'write', dataset: 'tank/data' });
				rows.push({ ...at, kind: 'txg_writer', txg: Math.floor(s / TXG_SECONDS), verified: true });
			}
			if (s % TXG_SECONDS === 0 && w(s - 1)) rows.push({ ...at, kind: 'txg_sync', txg: s / TXG_SECONDS - 1 });
		}
		const drainGaps = gaps.filter(g => g.to_ms >= t * 1000 && g.from_ms < (t + TICK) * 1000);
		const feed = {
			rows,
			next_seq: t,
			dropped: 0,
			gaps: drainGaps,
			from_ms: from * 1000,
			through_ms: (t + TICK) * 1000,
		};
		flushIoSessions(db, await capture.ingest(feed, probe, signal, () => {}));
		const activity = buildCaptureGroups(
			rows.filter(r => r.kind === 'activity'),
			drainGaps,
		);
		flushIoSessions(db, table.ingest(activity, t + TICK, t + TICK));
		recordCaptureDrain(db, ['tank'], t, t + TICK, drainGaps);
	}
}

const coverage = (db: Db) => captureCoverage(db, 'tank', { from: START, to: NOW }).writers;
const writer = (db: Db) => observedPoolIo(db, 'tank', { from: START, to: NOW }).find(b => b.name === 'writer');
const check = (db: Db, id: string) => buildSleepInspection(db, new Map(), NOW).pools[0]!.checks.find(c => c.id === id)!;
const raised = (db: Db) => poolAppDataRule.evaluate(ctx(db)).map(d => d.key);
const logicalSeconds = (db: Db) =>
	db
		.query<{ seconds: number }, []>(
			"SELECT SUM(active_seconds) AS seconds FROM io_sessions WHERE capture_kind = 'ebpf_activity'",
		)
		.get()!.seconds;

// The pinned file-event release raised tank:writer for the continuous writer and stayed silent for the intermittent one.
describe('busy replay', () => {
	test(
		'eBPF: a continuous writer raises on logical active seconds, not on its flush seconds',
		async () => {
			const db = setup();
			await replayEbpf(db, continuous);
			expect(logicalSeconds(db)).toBe(NOW - START);
			expect(writer(db)?.seconds).toBe((NOW - START) / TXG_SECONDS - 1);
			expect(raised(db)).toEqual(['tank:writer']);
			expect(poolAppDataRule.evaluate(ctx(db))[0]!.detail).toContain(
				'observed logical file activity in ~100% of the last 12h',
			);
			expect(check(db, 'io_busy')).toMatchObject({
				verdict: 'flag',
				facts: [
					{ label: 'eBPF activity capture', value: '12 h of 12 h' },
					{ label: 'writer', value: '100% active seconds' },
				],
			});
			expect(check(db, 'io_awake').verdict).toBe('info');
		},
		REPLAY_TIMEOUT,
	);

	for (const [label, offset, seconds] of [
		['identical', 0, 18000],
		['partially overlapping', 9000, 27000],
		['disjoint', 18000, 36000],
	] as const) {
		test(
			`${label} workers count once in both the alert and Sleep Inspection`,
			() => {
				const db = setup();
				const table = new SessionTable(120);
				for (const [i, shift] of [0, offset].entries()) {
					const rows: IoCaptureRow[] = Array.from({ length: 18000 }, (_, n) => ({
						kind: 'activity',
						op: 'write',
						pool: 'tank',
						dataset: 'tank/data',
						first_ms: (START + shift + n) * 1000 + 100,
						last_ms: (START + shift + n) * 1000 + 900,
						proc: { pid: i + 1, start: String(i + 1), comm: 'worker' + i, container_id: 'abc', container: 'app' },
					}));
					flushIoSessions(db, table.ingest(buildCaptureGroups(rows, []), START + shift + 18000));
				}
				expect(logicalSeconds(db)).toBe(36000);
				expect(busyIdentities(db, START, NOW)).toEqual([{ pool: 'tank', identity: 'app', isContainer: true, seconds }]);
				expect(raised(db)).toEqual(seconds === 36000 ? ['tank:app'] : []);
				expect(check(db, 'io_busy')).toMatchObject({
					verdict: seconds === 36000 ? 'flag' : 'info',
					facts: [
						{ label: 'app (container)', value: `${Math.round((100 * seconds) / (NOW - START))}% active seconds` },
					],
				});
			},
			REPLAY_TIMEOUT,
		);
	}

	test('same-name host services share sparse seconds, across drains, gaps and window edges', () => {
		const db = setup();
		const table = new SessionTable(120);
		const rows = (times: number[]): IoCaptureRow[] =>
			times.flatMap(t =>
				[31, 32].map(pid => ({
					kind: 'activity' as const,
					op: 'write' as const,
					pool: 'tank',
					first_ms: t * 1000 + 100,
					last_ms: t * 1000 + 900,
					proc: { pid, start: String(pid), comm: 'worker', cgroup_path: `/system.slice/${pid}.service` },
				})),
			);
		for (const times of [
			[START - 1, START, START + 5],
			[START + 5, START + 10, NOW - 1, NOW],
		]) {
			const groups = buildCaptureGroups(rows(times), [
				{ from_ms: (START + 10) * 1000, to_ms: (START + 11) * 1000, stream: 'activity' },
			]);
			expect(groups).toHaveLength(2);
			flushIoSessions(db, table.ingest(groups, times.at(-1)!));
		}
		expect(busyIdentities(db, START, NOW)).toEqual([
			{ pool: 'tank', identity: 'worker', isContainer: false, seconds: 3 },
		]);
		expect(busyIdentities(db, START + 1, START + 5)).toEqual([]);
	});

	test('legacy totals cannot double-count overlapping workers or suppress a new workload', () => {
		const db = setup();
		const old = db.prepare(`
			INSERT INTO io_sessions (process_name, container_name, pool, started_at, ended_at, active_seconds, capture_kind)
			VALUES ('worker', 'legacy', 'tank', ?, ?, ?, 'ebpf_activity')
		`);
		old.run(START, START + 17999, 18000);
		old.run(START, START + 17999, 18000);
		old.run(START + 18000, START + 18009, 4);
		const rows: IoCaptureRow[] = Array.from({ length: NOW - START }, (_, n) => ({
			kind: 'activity',
			op: 'write',
			pool: 'tank',
			proc,
			first_ms: (START + n) * 1000,
			last_ms: (START + n) * 1000,
		}));
		flushIoSessions(db, new SessionTable(120).ingest(buildCaptureGroups(rows, []), NOW));
		expect(raised(db)).toEqual(['tank:writer']);
		expect(busyIdentities(db, START, NOW).find(b => b.identity === 'legacy')?.seconds).toBe(18004);
		expect(busyIdentities(db, START + 18002, NOW).find(b => b.identity === 'legacy')).toMatchObject({
			seconds: 2,
			lowerBound: true,
		});
	});

	test(
		'eBPF: an intermittent writer stays silent',
		async () => {
			const db = setup();
			await replayEbpf(db, intermittent);
			expect(logicalSeconds(db)).toBe((NOW - START) / 6);
			expect(writer(db)?.seconds).toBe((NOW - START) / 6 / TXG_SECONDS);
			expect(raised(db)).toEqual([]);
			expect(check(db, 'io_busy').verdict).toBe('info');
		},
		REPLAY_TIMEOUT,
	);

	test(
		'disabling capture leaves a hole and no inferred activity on either side of a flush',
		async () => {
			const db = setup();
			const off = { from: START + 2 * H, to: START + 10 * H };
			await replayEbpf(db, continuous, START, NOW, [off]);
			expect(coverage(db)).toEqual([
				{ from: START, to: off.from },
				{ from: off.to, to: NOW },
			]);
			expect(writer(db)?.seconds).toBe((4 * H) / TXG_SECONDS - 2);
			expect(raised(db)).toEqual([]);
			expect(check(db, 'io_awake')).toMatchObject({
				verdict: 'info',
				facts: [
					{ label: 'Read-miss capture', value: '4 h of 12 h' },
					{ label: 'Writer capture', value: '4 h of 12 h' },
					{ label: 'writer', value: '2,878 s' },
				],
			});
		},
		REPLAY_TIMEOUT,
	);

	test(
		'no named evidence stays unknown even while eBPF drains successfully',
		async () => {
			const db = setup();
			await replayEbpf(db, () => false, START, START + 30);
			expect(check(db, 'io_awake')).toMatchObject({
				verdict: 'unknown',
				facts: [
					{ label: 'Read-miss capture', value: '30 s of 12 h' },
					{ label: 'Writer capture', value: '30 s of 12 h' },
				],
			});
			expect(writer(db)).toBeUndefined();
		},
		REPLAY_TIMEOUT,
	);
});
