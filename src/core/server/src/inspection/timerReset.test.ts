import { describe, expect, test } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '../db';
import { insertPlatterIo, type PlatterIoBucket } from '../db/queries/platterIo';
import { duration, loadPlatterMinutes, observeTimerReset, timerResetCheck } from './timerReset';

const M = 60;
const H = 3600;
const NOW = 1_700_000_040 + 2 * 86_400;

type Db = ReturnType<typeof openMemoryDb>;

function setup(): Db {
	const db = openMemoryDb();
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW);
	return db;
}

function drive(db: Db, device: string, standby: string | null = '30', tier = 'spinning'): number {
	const id = registerDisk(db, { device, pool: 'tank', serial: device, hdd_standby: standby });
	insertState(db, device, tier === 'sleep' ? 'STANDBY' : 'ACTIVE', tier as 'spinning', NOW - 2 * 86_400);
	return id;
}

// One character per minute, the last ending at `end`: `q` idle, `i` I/O, `r` reset, `.` no row.
function platter(db: Db, diskId: number, pattern: string, end = NOW): void {
	const start = end - pattern.length * M;
	const rows: PlatterIoBucket[] = [];
	[...pattern].forEach((c, i) => {
		if (c === '.') return;
		const t = start + i * M;
		const io = c === 'i' ? 3 : 0;
		rows.push({
			bucket_start: t,
			disk_id: diskId,
			reset: c === 'r',
			reads: io,
			writes: 0,
			sectors_read: io * 8,
			sectors_written: 0,
			io_ticks: 0,
			sampled_from: t,
			sampled_to: t + M,
		});
	});
	insertPlatterIo(db, rows);
}

// A day of I/O every 10 minutes, then `tail` minutes.
const day = (tail: string) => `${'qqqqqqqqqi'.repeat((1440 - tail.length) / 10)}${tail}`;

function observe(db: Db, config: Record<string, string> = {}, diskId = 1) {
	const all = db.prepare('SELECT id, hdd_standby FROM disks').all() as { id: number; hdd_standby: string | null }[];
	const members = all.map(d => ({ diskId: d.id, standby: d.hdd_standby, unsupported: false }));
	return observeTimerReset(db, config, members, NOW).get(diskId)!;
}

const check = (db: Db, config: Record<string, string> = {}, diskId = 1) =>
	timerResetCheck(observe(db, config, diskId), NOW);

const fact = (c: ReturnType<typeof check>, label: string) => c.facts.find(f => f.label === label)?.value;

describe('timer reset row (#409)', () => {
	test('flags a drive spinning through a quiet stretch past T plus one poll, and says what it means', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(45)}i${'q'.repeat(9)}`));
		const c = check(db);
		expect(c).toMatchObject({ id: 'timer_reset', status: 'shipped', verdict: 'flag', issues: [409] });
		expect(c.summary).toContain('for 45 min, past its 30 min standby timer');
		expect(c.summary).toContain('reset its idle timer without moving data');
		expect(c.summary).toContain('temperature or SMART polling');
		expect(c.summary).toContain('single CHECK POWER MODE since #414');
		expect(fact(c, 'HDD Standby')).toBe('30 min');
		expect(fact(c, 'Flags past')).toBe('30 min 30 s (the timer plus one 30 s poll)');
		expect(fact(c, 'Longest quiet, spinning')).toBe('45 min, from 55 min ago to 10 min ago');
		expect(fact(c, 'Ended by')).toBe('platter I/O');
		expect(fact(c, 'Platter measured, last 24h')).toBe('100%');
	});

	test('a stretch still running at the last measured minute reads as reaching now', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(40)}`));
		const c = check(db);
		expect(c.verdict).toBe('flag');
		expect(fact(c, 'Longest quiet, spinning')).toBe('40 min, from 40 min ago to now');
		expect(fact(c, 'Ended by')).toContain('still quiet');
	});

	test('counts every stretch past the bar and reports the longest', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(35)}i${'q'.repeat(60)}i${'q'.repeat(40)}i`));
		const c = check(db);
		expect(fact(c, 'Stretches past the bar')).toBe('3');
		expect(fact(c, 'Longest quiet, spinning')).toStartWith('1h, ');
	});

	test('a quiet stretch exactly at T is not a finding: the I/O explains the wakefulness', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(30)}i`));
		const c = check(db);
		expect(c.verdict).toBe('none');
		expect(c.summary).toBe(
			'Did not sleep in the last 24h, but platter I/O broke every quiet stretch before 30 min 30 s (longest 30 min), so the I/O explains it.',
		);
		expect(fact(c, 'Longest quiet, spinning (under the bar)')).toBe('30 min, from 31 min ago to 1 min ago');
	});

	test('a drive that slept on time is not a finding', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(60)}`));
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 30 * M + 10);
		const c = check(db);
		expect(c.verdict).toBe('none');
		expect(c.summary).toBe('Slept in the last 24h, and no quiet, spinning stretch outlasted 30 min 30 s.');
	});

	test('a drive that slept late still flags, and says sleep ended the stretch', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(60)}`));
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 15 * M + 10);
		const c = check(db);
		expect(c.verdict).toBe('flag');
		expect(fact(c, 'Ended by')).toBe('the drive going to sleep');
	});

	test('reduced-RPM idle counts as awake, and the row says so', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(50)}i`));
		insertState(db, '/dev/sda', 'IDLE_C', 'low_power', NOW - 30 * M);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 20 * M);
		const c = check(db);
		expect(c.verdict).toBe('flag');
		expect(c.summary).toContain('reduced-RPM idle, which is still awake');
		expect(fact(c, 'Power state')).toBe('spinning and reduced-RPM idle, awake throughout');
	});

	test('the margin is the configured poll interval', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(31)}i`));
		expect(check(db).verdict).toBe('flag');
		const slow = check(db, { poll_interval_seconds: '120' });
		expect(slow.verdict).toBe('none');
		expect(fact(slow, 'Flags past')).toBe('32 min (the timer plus one 2 min poll)');
	});

	describe('coverage', () => {
		test('an unsampled minute inside a long quiet run is unknown, never a finding', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(20)}.${'q'.repeat(20)}i`));
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toBe(
				'Cannot rule it out: 41 min with no measured I/O and no sleep also had minutes with no platter sample, long enough to hide a stretch past 30 min 30 s.',
			);
			expect(fact(c, 'Could not be measured')).toBe('41 min from 42 min ago: minutes with no platter sample');
		});

		test('a reset bucket inside a long quiet run is unknown', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(20)}r${'q'.repeat(20)}i`));
			expect(check(db).summary).toContain('platter counters that reset');
		});

		test('a short gap between I/O cannot hide a stretch, so it does not block a verdict', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(10)}..${'q'.repeat(10)}i`));
			expect(check(db).verdict).toBe('none');
		});

		test('a backfilled minute SpinWatch was not running for names that', () => {
			const db = setup();
			db.prepare('UPDATE daemon_sessions SET last_seen_at = ?').run(NOW - 30 * M);
			db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 25 * M, NOW);
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(40)}i`));
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('time SpinWatch was not running');
		});

		test('an unreadable power state is a gap, not awake', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(40)}i`));
			insertState(db, '/dev/sda', 'UNREADABLE', 'unreadable', NOW - 20 * M);
			insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 18 * M);
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('an unreadable power state');
		});

		test('no platter rows at all is unknown', () => {
			const db = setup();
			drive(db, '/dev/sda');
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('No platter I/O recorded');
			expect(fact(c, 'Could not be measured')).toBeUndefined();
			expect(fact(c, 'Platter measured, last 24h')).toBe('0%');
		});

		test('the window ends at the newest recorded minute, so pending minutes are not a gap', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(29)}`), NOW - 3 * M);
			const o = observe(db);
			expect(o.window.to).toBe(NOW - 3 * M);
			expect(o.outcome).toBe('io_explains');
		});

		test('measured share counts only measured, non-reset minutes', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, `${'.'.repeat(720)}r${'qqqi'.repeat(179)}iqq`);
			const c = check(db);
			expect(fact(c, 'Platter measured, last 24h')).toBe('50%');
			expect(c.verdict).toBe('unknown');
		});
	});

	describe('not applicable', () => {
		test('Always On has no timer to reset', () => {
			const db = setup();
			const id = drive(db, '/dev/sda', 'ALWAYS ON');
			platter(db, id, day('q'.repeat(60)));
			const c = check(db);
			expect(c).toMatchObject({ verdict: 'none', facts: [] });
			expect(c.summary).toStartWith('Not applicable: HDD Standby is Always On');
		});

		test('an unreported HDD Standby has no timer to measure against', () => {
			const db = setup();
			drive(db, '/dev/sda', null);
			const c = check(db);
			expect(c.verdict).toBe('none');
			expect(c.summary).toContain('has not reported');
		});

		test('a value that is not minutes is named, not guessed', () => {
			const db = setup();
			drive(db, '/dev/sda', 'SOMETHING');
			expect(check(db).summary).toContain('reads “SOMETHING”');
		});

		test('a drive SpinWatch reads no power state from is unknown', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day('q'.repeat(60)));
			const o = observeTimerReset(db, {}, [{ diskId: id, standby: '30', unsupported: true }], NOW).get(id)!;
			expect(timerResetCheck(o, NOW)).toMatchObject({ verdict: 'unknown', facts: [] });
			expect(o.scan).toBeNull();
		});
	});

	test('each drive is judged on its own rows', () => {
		const db = setup();
		const quiet = drive(db, '/dev/sda');
		const busy = drive(db, '/dev/sdb');
		platter(db, quiet, day('q'.repeat(60)));
		platter(db, busy, day('qi'.repeat(30)));
		expect(check(db, {}, quiet).verdict).toBe('flag');
		expect(check(db, {}, busy).verdict).toBe('none');
	});
});

describe('loadPlatterMinutes', () => {
	test('one ordered scan of the primary key, with no sort step', () => {
		const db = setup();
		const plan = db
			.prepare(
				'EXPLAIN QUERY PLAN SELECT bucket_start, disk_id FROM platter_io WHERE bucket_start >= 0 AND bucket_start < 1 ORDER BY bucket_start',
			)
			.all() as { detail: string }[];
		const detail = plan.map(p => p.detail).join(' | ');
		expect(detail).toContain('USING PRIMARY KEY');
		expect(detail).not.toContain('TEMP B-TREE');
	});

	test('keeps only the asked-for drives, in time order, and grades reset and I/O', () => {
		const db = setup();
		const a = drive(db, '/dev/sda');
		const b = drive(db, '/dev/sdb');
		platter(db, a, 'qir');
		platter(db, b, 'iii');
		const got = loadPlatterMinutes(db, { from: NOW - 3 * M, to: NOW }, new Set([a]));
		expect([...got.keys()]).toEqual([a]);
		expect(got.get(a)!.map(m => m.activity)).toEqual(['idle', 'io', 'reset']);
	});

	test('a week across twenty drives stays fast', () => {
		const db = setup();
		const ids = Array.from({ length: 20 }, (_, i) => drive(db, `/dev/sd${String.fromCharCode(97 + i)}`));
		for (const id of ids) platter(db, id, 'qqqqqqqqqi'.repeat(7 * 144));
		const t0 = performance.now();
		const out = observeTimerReset(
			db,
			{},
			ids.map(diskId => ({ diskId, standby: '30', unsupported: false })),
			NOW,
			7 * 86_400,
		);
		const ms = performance.now() - t0;
		expect(out.size).toBe(20);
		expect([...out.values()].every(o => o.outcome === 'io_explains')).toBe(true);
		expect(ms).toBeLessThan(5_000);
	});
});

test('duration', () => {
	expect(duration(30)).toBe('30 s');
	expect(duration(1830)).toBe('30 min 30 s');
	expect(duration(3600)).toBe('1h');
	expect(duration(2 * H + 14 * M)).toBe('2h 14m');
});
