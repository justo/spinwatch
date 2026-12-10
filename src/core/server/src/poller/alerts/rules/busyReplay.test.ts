import { describe, expect, test } from 'bun:test';
import { flushIoSessions, insertState, openMemoryDb, registerDisk } from '../../../db';
import { captureCoverage, observedPoolIo, recordCaptureDrain } from '../../../db/queries/captureSpans';
import { buildSleepInspection } from '../../../inspection';
import { buildCaptureGroups, CaptureSessions } from '../../capture-sessions';
import type { IoCaptureGap, IoCaptureRow, ProbeClient, ProbeEvent } from '../../probe-client';
import { buildPoolGroups } from '../../sampler';
import { SessionTable } from '../../sessions';
import type { AlertContext } from '../types';
import { poolAppDataRule } from './poolAppData';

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

// Fanotify: every write is a file event, drained into SessionTable each sampler tick.
function replayFanotify(db: Db, w: Workload, from = START, to = NOW, off: Off[] = []) {
	const table = new SessionTable(120, TICK);
	for (let t = from; t < to; t += TICK) {
		if (isOff(off, t)) continue;
		const events: ProbeEvent[] = activeSeconds(w, t, t + TICK).map(s => ({
			process: 'writer',
			pid: 7,
			op: 'write',
			path: '/mnt/tank/data/file',
			at: new Date(s * 1000).toISOString(),
		}));
		flushIoSessions(db, table.ingest(buildPoolGroups(events, { '/mnt/tank': 'tank' }), t + TICK));
	}
}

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
	const table = new SessionTable(120, TICK);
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
const check = (db: Db, id: string) => buildSleepInspection(db, NOW).pools[0]!.checks.find(c => c.id === id)!;
const raised = (db: Db) => poolAppDataRule.evaluate(ctx(db)).map(d => d.key);
const logicalSeconds = (db: Db) =>
	db
		.query<{ seconds: number }, []>(
			"SELECT SUM(active_seconds) AS seconds FROM io_sessions WHERE capture_kind = 'ebpf_activity'",
		)
		.get()!.seconds;

// The pinned file-event release raised tank:writer for the continuous writer and stayed silent for the intermittent one.
describe('busy replay', () => {
	test('file events: a continuous writer raises and an intermittent one stays silent', () => {
		const db = setup();
		replayFanotify(db, continuous);
		expect(raised(db)).toEqual(['tank:writer']);
		expect(check(db, 'io_busy').summary).toMatch(/^writer had file activity across \d+% of the last 12 ?h\./);
		const quiet = setup();
		replayFanotify(quiet, intermittent);
		expect(raised(quiet)).toEqual([]);
	});

	test(
		'eBPF: a continuous writer raises on logical active seconds, not on its flush seconds',
		async () => {
			const db = setup();
			await replayEbpf(db, continuous);
			expect(logicalSeconds(db)).toBe(NOW - START);
			expect(writer(db)?.seconds).toBe((NOW - START) / TXG_SECONDS - 1);
			expect(raised(db)).toEqual(['tank:writer']);
			expect(poolAppDataRule.evaluate(ctx(db))[0]!.detail).toContain('logical file activity in ~100% of the last 12h');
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
		'a window split across a capture change raises on neither measure and labels the older one',
		async () => {
			const db = setup();
			replayFanotify(db, continuous, START, START + 6 * H);
			await replayEbpf(db, continuous, START + 6 * H, NOW);
			expect(raised(db)).toEqual([]);
			expect(coverage(db)).toEqual([{ from: START + 6 * H, to: NOW }]);
			expect(writer(db)?.seconds).toBe((6 * H) / TXG_SECONDS - 1);
			expect(check(db, 'io_busy').facts).toEqual([
				{ label: 'eBPF activity capture', value: '6 h of 12 h' },
				{ label: 'writer', value: '50% active seconds' },
				{ label: 'writer', value: '50% of 12h (file-event span, older measure)' },
			]);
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
