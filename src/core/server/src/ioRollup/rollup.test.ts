import { describe, expect, test } from 'bun:test';
import { flushIoSessions, insertWake, type IoSession, openMemoryDb, pruneIoSessions, registerDisk } from '../db';
import { driveIo } from './load';
import { backfillRollup, hourShares } from './rollup';

const H = 3600;
const T0 = 1_700_000_000 - (1_700_000_000 % H);

function session(p: Partial<IoSession> = {}): IoSession {
	return {
		id: null,
		process_name: 'rsync',
		container_id: '',
		container_name: '',
		pool: 'tank',
		dataset: 'tank/media',
		started_at: T0 + 1800,
		ended_at: T0 + 1800,
		read_count: 0,
		write_count: 0,
		sample_count: 1,
		active_seconds: 0,
		open: true,
		...p,
	};
}

const rollup = (db: ReturnType<typeof openMemoryDb>) =>
	db
		.prepare(
			'SELECT hour_start, proc_key, active_seconds, read_count, write_count, sessions FROM io_rollup_hourly ORDER BY hour_start',
		)
		.all() as { hour_start: number; proc_key: string; active_seconds: number; read_count: number; sessions: number }[];

describe('hourShares', () => {
	test('spreads counts over the hours by time, the session counted once', () => {
		const shares = hourShares(T0 + 1800, T0 + 2 * H + 1800, { active: 120, reads: 40, writes: 0, sessions: 1 });
		expect(shares.map(s => [s.hour - T0, s.active, s.reads, s.sessions])).toEqual([
			[0, 30, 10, 1],
			[H, 60, 20, 0],
			[2 * H, 30, 10, 0],
		]);
	});
});

describe('the rollup', () => {
	test('a growing session adds only its growth, to the hours it grew in', () => {
		const db = openMemoryDb();
		const s = session({ active_seconds: 10, read_count: 5 });
		flushIoSessions(db, [s]);
		Object.assign(s, { ended_at: T0 + H + 600, active_seconds: 70, read_count: 25 });
		flushIoSessions(db, [s]);
		const rows = rollup(db);
		expect(
			rows.map(r => [r.hour_start - T0, Math.round(r.active_seconds), Math.round(r.read_count), r.sessions]),
		).toEqual([
			[0, 10 + 45, 5 + 15, 1],
			[H, 15, 5, 0],
		]);
		const total = rows.reduce((a, r) => a + r.active_seconds, 0);
		expect(total).toBeCloseTo(70);
	});

	test('a rolled-back write leaves new sessions ready to retry', () => {
		const db = openMemoryDb();
		const first = session({ active_seconds: 10 });
		const second = session({ process_name: 'smbd', active_seconds: 20 });
		db.exec(`
			CREATE TRIGGER fail_rollup BEFORE INSERT ON io_rollup_hourly
			WHEN NEW.process_name = 'smbd'
			BEGIN SELECT RAISE(ABORT, 'test rollup failure'); END
		`);
		expect(() => flushIoSessions(db, [first, second])).toThrow('test rollup failure');
		expect(first.id).toBeNull();
		expect(second.id).toBeNull();
		expect(rollup(db)).toEqual([]);
		db.exec('DROP TRIGGER fail_rollup');
		flushIoSessions(db, [first, second]);
		expect(rollup(db)).toHaveLength(2);
	});

	test('outlives io_sessions retention', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ active_seconds: 30, open: false })]);
		pruneIoSessions(db, 7, T0 + 30 * 86_400);
		expect(db.prepare('SELECT COUNT(*) AS n FROM io_sessions').get()).toEqual({ n: 0 });
		expect(rollup(db)).toHaveLength(1);
	});

	test('the migration backfills from the sessions still held', () => {
		const db = openMemoryDb();
		flushIoSessions(db, [session({ active_seconds: 30 })]);
		db.exec('DELETE FROM io_rollup_hourly');
		backfillRollup(db);
		expect(rollup(db).map(r => [r.proc_key, Math.round(r.active_seconds)])).toEqual([['n:rsync', 30]]);
	});
});

describe('driveIo', () => {
	test('ranks processes on the drive’s pool by wakes of that drive, then IO, with others folded', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0, id);
		flushIoSessions(db, [
			session({ process_name: 'rsync', active_seconds: 600 }),
			session({ process_name: 'smbd', started_at: T0 + H, ended_at: T0 + H, active_seconds: 30 }),
			session({ process_name: 'elsewhere', pool: 'backup', active_seconds: 900 }),
		]);
		insertWake(db, {
			device: '/dev/sda',
			pool: 'tank',
			woken_at: T0 + H + 5,
			attributions: [
				{
					process_name: 'smbd',
					pool: 'tank',
					read_count: 1,
					write_count: 0,
					first_event_at: T0 + H,
					last_event_at: T0 + H + 4,
					confidence: 'high',
					is_primary: true,
				},
			],
		});
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: T0 + 2 * H });
		const io = driveIo(db, id, [T0, T0 + H, T0 + 3 * H], 2)!;
		expect(io.pool).toBe('tank');
		expect(io.processes.map(p => [p.name, p.wakes, p.active_seconds, p.bins])).toEqual([
			['smbd', 1, 30, [0, 30]],
			['unattributed', 1, 0, [0, 0]],
		]);
		expect(io.others).toEqual({ processes: 1, active_seconds: 600, wakes: 0 });
	});

	test('an hour straddling the range start counts only its share inside', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0, id);
		flushIoSessions(db, [session({ started_at: T0, ended_at: T0 + H, active_seconds: 3000, open: false })]);
		const io = driveIo(db, id, [T0 + H / 2, T0 + H])!;
		expect(io.processes[0]).toMatchObject({ name: 'rsync', active_seconds: 1500, sessions: 0, bins: [1500] });
	});

	test('the current hour spreads its IO over the part that has passed', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0, id);
		flushIoSessions(db, [session({ started_at: T0, ended_at: T0 + 600, active_seconds: 540, open: false })]);
		const io = driveIo(db, id, [T0 + 300, T0 + 600], undefined, T0 + 600)!;
		expect(io.processes[0]).toMatchObject({ name: 'rsync', active_seconds: 270, bins: [270] });
	});

	test('follows pool membership over time and splits hours at display bin boundaries', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0 + H, id);
		db.prepare(
			"INSERT INTO pool_memberships (disk_id, pool, device, joined_at, left_at) VALUES (?, 'backup', '/dev/sda', ?, ?)",
		).run(id, T0, T0 + H);
		flushIoSessions(db, [
			session({ pool: 'backup', process_name: 'cp', started_at: T0, ended_at: T0 + H, active_seconds: 120 }),
			session({ pool: 'tank', process_name: 'unrelated', started_at: T0, ended_at: T0 + H, active_seconds: 180 }),
			session({ pool: 'tank', started_at: T0 + H, ended_at: T0 + 2 * H, active_seconds: 240 }),
		]);

		const io = driveIo(db, id, [T0, T0 + H / 2, T0 + 2 * H])!;
		expect(io.processes.map(p => [p.name, p.bins])).toEqual([
			['rsync', [0, 240]],
			['cp', [60, 60]],
		]);
	});

	test('keeps hourly IO estimates continuous across a device path change in the same pool', () => {
		const db = openMemoryDb();
		const drive = { pool: 'fixture-pool', serial: 'FIXTURE-DRIVE' };
		const id = registerDisk(db, { ...drive, device: '/dev/fixture-a' }, T0);
		flushIoSessions(db, [
			session({ pool: drive.pool, started_at: T0, ended_at: T0 + H / 4, active_seconds: 600, open: false }),
		]);
		const edges = [T0, T0 + H / 2, T0 + H];
		const before = driveIo(db, id, edges);
		expect(before?.processes[0]).toMatchObject({ active_seconds: 600, bins: [300, 300] });
		registerDisk(db, { ...drive, device: '/dev/fixture-b' }, T0 + H / 2);
		expect(driveIo(db, id, edges)).toEqual(before);
	});

	test('ZFS maintenance spans count as IO for as long as they ran', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0, id);
		db.prepare(
			"INSERT INTO maintenance_spans (pool, kind, started_at, ended_at, last_seen_at) VALUES ('tank', 'scrub', ?, ?, ?)",
		).run(T0 + 1800, T0 + H + 600, T0 + H + 600);
		const io = driveIo(db, id, [T0, T0 + H, T0 + 2 * H])!;
		expect(io.processes).toEqual([
			expect.objectContaining({ name: 'ZFS scrub', active_seconds: 2400, sessions: 1, bins: [1800, 600] }),
		]);
	});
	test('names the activity measure a range holds, marking a range that mixes the legacy estimate with eBPF', () => {
		const db = openMemoryDb();
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(T0, id);
		flushIoSessions(db, [
			session({ started_at: T0 + 60, ended_at: T0 + 119, active_seconds: 59, open: false }),
			session({ started_at: T0 + H + 60, ended_at: T0 + H + 65, active_seconds: 6, capture_kind: 'ebpf_activity' }),
			session({ started_at: T0 + 2 * H + 60, ended_at: T0 + 2 * H + 119, active_seconds: 59, open: false }),
			session({
				started_at: T0 + 2 * H + 200,
				ended_at: T0 + 2 * H + 205,
				active_seconds: 6,
				capture_kind: 'ebpf_activity',
			}),
		]);
		const range = (from: number, to: number) => driveIo(db, id, [from, to], undefined, T0 + 4 * H)!;
		expect(range(T0 + 2 * H, T0 + 3 * H)).toMatchObject({
			activity_measure: 'mixed',
			processes: [{ active_seconds: 65, bins: [65] }],
		});
		expect(range(T0, T0 + H).activity_measure).toBe('file_events');
		expect(range(T0 + H, T0 + 2 * H).activity_measure).toBe('ebpf');
		expect(range(T0 + 3 * H, T0 + 4 * H).activity_measure).toBeNull();
	});
});
