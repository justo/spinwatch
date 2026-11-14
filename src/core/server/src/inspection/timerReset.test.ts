import { describe, expect, test } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '../db';
import { insertPlatterIo, PLATTER_MINUTES_SQL, type PlatterIoBucket, platterMinutes } from '../db/queries/platterIo';
import { powerPollSpans, recordPowerPoll } from '../db/queries/powerPolls';
import { elapsed, observeTimerReset, type TimerResetOptions, timerResetCheck } from './timerReset';

const M = 60;
const H = 3600;
const NOW = 1_700_000_040 + 2 * 86_400;

type Db = ReturnType<typeof openMemoryDb>;

function setup(): Db {
	const db = openMemoryDb();
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW);
	return db;
}

function drive(db: Db, device: string, standby: string | null = '30', epc?: object): number {
	const id = registerDisk(db, {
		device,
		pool: 'tank',
		serial: device,
		hdd_standby: standby,
		epc: epc ? JSON.stringify(epc) : undefined,
	});
	db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 2 * 86_400);
	return id;
}

type Row = Partial<PlatterIoBucket> & { bucket_start: number };

// One character per minute, the last ending at `end`: `q` idle, `i` I/O, `r` reset, `.` no row.
function platter(db: Db, diskId: number, pattern: string, end = NOW, shape: (r: Row) => Row = r => r): void {
	const start = end - pattern.length * M;
	const rows: PlatterIoBucket[] = [];
	[...pattern].forEach((c, i) => {
		if (c === '.') return;
		const t = start + i * M;
		const io = c === 'i' ? 3 : 0;
		rows.push({
			disk_id: diskId,
			reset: c === 'r',
			reads: io,
			writes: 0,
			sectors_read: io * 8,
			sectors_written: 0,
			io_ticks: 0,
			sampled_from: t,
			sampled_to: t + M,
			...shape({ bucket_start: t }),
		} as PlatterIoBucket);
	});
	insertPlatterIo(db, rows);
}

// A day of I/O every 10 minutes, then `tail` minutes.
const day = (tail: string) => `${'qqqqqqqqqi'.repeat((1440 - tail.length) / 10)}${tail}`;

const defaults: TimerResetOptions = { pollIntervalSeconds: 30, recording: true, powerPollSince: NOW - 7 * 86_400 };

function observe(db: Db, opts: Partial<TimerResetOptions> = {}, diskId = 1) {
	const members = (
		db.prepare('SELECT id, hdd_standby, hdd_standby_changed_at, epc FROM disks').all() as {
			id: number;
			hdd_standby: string | null;
			hdd_standby_changed_at: number | null;
			epc: string | null;
		}[]
	).map(d => ({
		diskId: d.id,
		standby: d.hdd_standby,
		standbyChangedAt: d.hdd_standby_changed_at,
		epc: d.epc,
		unsupported: false,
	}));
	return observeTimerReset(db, members, NOW, { ...defaults, ...opts }).get(diskId)!;
}

const check = (db: Db, opts: Partial<TimerResetOptions> = {}, diskId = 1) =>
	timerResetCheck(observe(db, opts, diskId), NOW);

const fact = (c: ReturnType<typeof check>, label: string) => c.facts.find(f => f.label === label)?.value;

describe('timer reset row (#409)', () => {
	test('flags a drive spinning through a quiet stretch past the bar, and names every candidate', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(45)}i${'q'.repeat(9)}`));
		const c = check(db);
		expect(c).toMatchObject({ id: 'timer_reset', status: 'shipped', verdict: 'flag', issues: [409] });
		expect(c.summary).toStartWith(
			'Spinning with no platter I/O for 45 min, beyond the expected standby window for its 30 min timer.',
		);
		expect(c.summary).toContain('Commands may be resetting its idle timer without moving data');
		expect(c.summary).toContain('temperature or SMART polling');
		expect(c.summary).toContain('a daily identity read and a 6-hourly EPC read');
		expect(c.summary).toContain('#416');
		expect(c.summary).toEndWith('SpinWatch’s per-tick poll is a single CHECK POWER MODE (#414).');
		expect(fact(c, 'HDD Standby')).toBe('30 min');
		expect(fact(c, 'Flags past')).toBe('41 min 30 s (the timer, 10 min grace, one 30 s poll and one minute)');
		expect(fact(c, 'Longest quiet, spinning')).toBe('45 min, from 55 min ago to 10 min ago');
		expect(fact(c, 'Ended by')).toBe('platter I/O');
		expect(fact(c, 'Platter measured')).toBe('100% of the window');
	});

	test('a stretch still running at the last measured minute reaches now', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(42)}`));
		const c = check(db);
		expect(c.verdict).toBe('flag');
		expect(fact(c, 'Longest quiet, spinning')).toBe('42 min, from 42 min ago to now');
		expect(fact(c, 'Ended by')).toContain('still quiet');
	});

	test('a stretch cut by the window start says it may have begun earlier', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, `${'q'.repeat(100)}${'qqqqqqqqqi'.repeat(134)}`);
		const c = check(db);
		expect(c.summary).toStartWith('Spinning with no platter I/O for at least 1h 49m,');
		expect(fact(c, 'Longest quiet, spinning')).toBe('at least 1h 49m, from before 24h ago to 22h 11m ago');
	});

	test('counts every stretch past the bar and reports the longest', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(45)}i${'q'.repeat(60)}i${'q'.repeat(42)}i`));
		const c = check(db);
		expect(fact(c, 'Stretches past the bar')).toBe('3');
		expect(fact(c, 'Longest quiet, spinning')).toStartWith('1h, ');
	});

	test('a quiet stretch under the buffered threshold is not a finding', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(31)}i`));
		const c = check(db);
		expect(c.verdict).toBe('none');
		expect(c.summary).toBe(
			'Did not sleep in the last 24h, but no measured quiet, spinning stretch exceeded 41 min 30 s (longest 31 min).',
		);
		expect(fact(c, 'Longest quiet, spinning (under the bar)')).toBe('31 min, from 32 min ago to 1 min ago');
		platter(db, drive(db, '/dev/sdb'), day(`i${'q'.repeat(42)}i`));
		expect(check(db, {}, 2).verdict).toBe('flag');
	});

	test('a drive that sleeps on time, read with sample jitter and a full poll late, is not a finding', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		// The probe's brackets land 3s early; the drive parks 30 min after its last I/O,
		// and the tick that reads it asleep comes a whole poll plus a slow tick later.
		const jitter = (r: Row): Row => ({ ...r, sampled_from: r.bucket_start - 3, sampled_to: r.bucket_start + M - 3 });
		platter(db, id, day(`i${'q'.repeat(60)}`), NOW, jitter);
		const lastIo = NOW - 60 * M - 3;
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', lastIo + 30 * M + 30 + 25);
		const c = check(db);
		expect(c.verdict).toBe('none');
		expect(c.summary).toBe('Slept in the last 24h, and no quiet, spinning stretch outlasted 41 min 30 s.');
		expect(fact(c, 'Ended by')).toBe('the drive going to sleep');
	});

	for (const minutes of [35, 40]) {
		test(`a 30-minute drive sleeping after ${minutes} minutes is within the grace period`, () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(60)}`));
			insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - (60 - minutes) * M);
			const c = check(db);
			expect(c.verdict).toBe('none');
			expect(fact(c, 'Ended by')).toBe('the drive going to sleep');
		});
	}

	test('a 30-minute drive sleeping after 43 minutes is just past the bar and flags', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(60)}`));
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 17 * M);
		expect(check(db).verdict).toBe('flag');
	});

	test('the grace scales with the timer, clamped to 5–20 min', () => {
		const db = setup();
		platter(db, drive(db, '/dev/sda', '5'), day(`i${'q'.repeat(13)}i`));
		const short = check(db);
		expect(fact(short, 'Flags past')).toBe('11 min 30 s (the timer, 5 min grace, one 30 s poll and one minute)');
		expect(short.verdict).toBe('flag');
		const long = setup();
		platter(long, drive(long, '/dev/sda', '120'), day(`i${'q'.repeat(60)}i`));
		expect(fact(check(long), 'Flags past')).toBe('2h 21m (the timer, 20 min grace, one 30 s poll and one minute)');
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

	test('the margin includes ten minutes of grace, the effective poll interval and a minute', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(42)}i`));
		expect(check(db).verdict).toBe('flag');
		const slow = check(db, { pollIntervalSeconds: 120 });
		expect(slow.verdict).toBe('none');
		expect(fact(slow, 'Flags past')).toBe('43 min (the timer, 10 min grace, one 2 min poll and one minute)');
	});

	test('busy device time counts as I/O even with no completed request', () => {
		const db = setup();
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(20)}`), NOW - 20 * M);
		platter(db, id, 'q'.repeat(20), NOW, r => ({ ...r, io_ticks: r.bucket_start === NOW - 10 * M ? 4 : 0 }));
		expect(check(db).verdict).toBe('none');
	});

	describe('the drive’s own timer (EPC Standby Z)', () => {
		const quiet = (epc: object) => {
			const db = setup();
			platter(db, drive(db, '/dev/sda', '30', epc), day(`i${'q'.repeat(45)}i`));
			return check(db);
		};

		test('disabled: preserves candidates without inferring that HDD Standby is disabled', () => {
			const c = quiet({ supported: true, standby_z: { enabled: false, ms: 0 } });
			expect(c.verdict).toBe('flag');
			expect(c.summary).toContain('The drive reports EPC Standby Z disabled; it may still honour HDD Standby.');
			expect(c.summary).toContain('Candidates');
			expect(c.summary).not.toContain('may never have taken');
			expect(fact(c, 'Drive reports (EPC Standby Z)')).toBe('disabled');
		});

		test('a different value: names it', () => {
			const c = quiet({ supported: true, standby_z: { enabled: true, ms: 3_600_000 } });
			expect(c.summary).toContain(
				'The drive reports EPC Standby Z as 1h; this does not verify the 30 min HDD Standby timer.',
			);
			expect(c.summary).toContain('Candidates');
			expect(c.summary).not.toContain('may never have taken');
		});

		test('the same value: the candidates stand', () => {
			const c = quiet({ supported: true, standby_z: { enabled: true, ms: 1_800_000 } });
			expect(c.summary).toContain('Candidates');
			expect(fact(c, 'Drive reports (EPC Standby Z)')).toBe('30 min');
		});

		test('no EPC: the candidates stand, and nothing is claimed about the drive', () => {
			const c = quiet({ supported: false });
			expect(c.summary).toContain('Candidates');
			expect(fact(c, 'Drive reports (EPC Standby Z)')).toBeUndefined();
		});
	});

	describe('history from before the CHECK POWER MODE poll (#414)', () => {
		test('a stretch older than the first light poll says it may be SpinWatch’s old IDENTIFY', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(45)}i`));
			const c = check(db, { powerPollSince: NOW - 10 * M });
			expect(c.summary).toContain('This stretch predates SpinWatch’s CHECK POWER MODE poll (#414)');
			expect(c.summary).toContain('IDENTIFY');
		});

		test('a probe that never advertised it may still be the cause', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(45)}i`));
			expect(check(db, { powerPollSince: null }).summary).toContain(
				'This probe does not report the CHECK POWER MODE poll (#414)',
			);
		});
	});

	describe('an HDD Standby change', () => {
		test('stamps only a reported value that differs', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			const changedAt = () =>
				(db.prepare('SELECT hdd_standby_changed_at AS t FROM disks WHERE id = ?').get(id) as { t: number | null }).t;
			registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda', hdd_standby: '30' });
			registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda', hdd_standby: null });
			expect(changedAt()).toBeNull();
			registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: '/dev/sda', hdd_standby: '60' });
			expect(changedAt()).not.toBeNull();
		});

		test('is unknown, naming the change, until one bar has passed under the new value', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day('q'.repeat(60)));
			db.prepare('UPDATE disks SET hdd_standby_changed_at = ? WHERE id = ?').run(NOW - 10 * M, id);
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toBe(
				'HDD Standby changed to 30 min 10 min ago. Nothing is judged until one 41 min 30 s has passed under the new value.',
			);
			expect(fact(c, 'HDD Standby changed')).toBe('10 min ago');
		});

		test('never judges history from before it against the new timer', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(90)}${'qqqqqqqqqi'.repeat(12)}`));
			db.prepare('UPDATE disks SET hdd_standby_changed_at = ? WHERE id = ?').run(NOW - 2 * H, id);
			const o = observe(db);
			expect(o.window.from).toBe(NOW - 2 * H);
			expect(o.outcome).toBe('io_explains');
			expect(timerResetCheck(o, NOW).summary).toStartWith('Did not sleep since HDD Standby changed');
		});
	});

	describe('coverage', () => {
		test('an unsampled minute inside a long quiet run is unknown, never a finding', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(25)}.${'q'.repeat(25)}i`));
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toBe(
				'Cannot rule it out: 51 min with no measured I/O and no sleep also had minutes with no platter sample, long enough to hide a stretch past 41 min 30 s.',
			);
			expect(fact(c, 'Could not be measured')).toBe('51 min from 52 min ago: minutes with no platter sample');
		});

		test('a sampler stall that the next row bridges is still measured', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			const bridged = NOW - 27 * M;
			platter(db, id, day(`i${'q'.repeat(25)}.${'q'.repeat(25)}i`), NOW, r =>
				r.bucket_start === bridged + M ? { ...r, sampled_from: bridged } : r,
			);
			const c = check(db);
			expect(c.verdict).toBe('flag');
			expect(fact(c, 'Longest quiet, spinning')).toStartWith('51 min,');
		});

		test('a reset bucket inside a long quiet run is unknown', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(25)}r${'q'.repeat(25)}i`));
			expect(check(db).summary).toContain('platter counters that reset');
		});

		test('a short gap between I/O cannot hide a stretch, so it does not block a verdict', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(10)}..${'q'.repeat(10)}i`));
			expect(check(db).verdict).toBe('none');
		});

		test('a /drives outage with backfilled minutes is unknown, not a stale-state finding', () => {
			const db = setup();
			db.prepare('DELETE FROM power_poll_spans').run();
			db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(
				NOW - 2 * 86_400,
				NOW - 50 * M,
			);
			db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 5 * M, NOW);
			const id = drive(db, '/dev/sda');
			// The drive slept on time during the outage, but no tick read it, so
			// disk_states still carries ACTIVE; the recorder backfilled the minutes.
			platter(db, id, day(`i${'q'.repeat(55)}`));
			const c = check(db);
			expect(c.verdict).toBe('unknown');
			expect(c.summary).toContain('time SpinWatch was not reading its power state');
		});

		test('an unreadable power state is a gap, not awake', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day(`i${'q'.repeat(50)}i`));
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
			expect(fact(c, 'Platter measured')).toBe('0% of the window');
		});

		test('minutes within the recorder’s usual lag are pending, not a gap', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(29)}`), NOW - 3 * M);
			const o = observe(db);
			expect(o.window.to).toBe(NOW - 3 * M);
			expect(o.outcome).toBe('io_explains');
		});

		test('a recorder that stopped leaves its silence unsampled, not a shrunken window', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day(`i${'q'.repeat(29)}`), NOW - 20 * M);
			const o = observe(db);
			expect(o.window.to).toBe(NOW);
			expect(o.outcome).toBe('unresolved');
		});

		test('measured share counts measured, non-reset minutes', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), `${'.'.repeat(720)}r${'qqqi'.repeat(179)}iqq`);
			const c = check(db);
			expect(fact(c, 'Platter measured')).toBe('50% of the window');
			expect(c.verdict).toBe('unknown');
		});
	});

	describe('not judged', () => {
		test('Always On has no timer to reset', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda', 'ALWAYS ON'), day('q'.repeat(60)));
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

		test('paused while the probe is not recording', () => {
			const db = setup();
			platter(db, drive(db, '/dev/sda'), day('q'.repeat(60)));
			platter(db, drive(db, '/dev/sdb'), day(`i${'q'.repeat(45)}i`));
			expect(check(db, { recording: false })).toMatchObject({
				verdict: 'unknown',
				summary: 'The probe is not recording, so this rule is paused.',
			});
			expect(fact(check(db, { recording: false }, 2), 'Longest quiet, spinning')).toStartWith('45 min');
		});

		test('a drive SpinWatch reads no power state from is unknown', () => {
			const db = setup();
			const id = drive(db, '/dev/sda');
			platter(db, id, day('q'.repeat(60)));
			const member = { diskId: id, standby: '30', standbyChangedAt: null, epc: null, unsupported: true };
			const o = observeTimerReset(db, [member], NOW, defaults).get(id)!;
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

describe('platterMinutes', () => {
	test('the exported query is one ordered scan of the primary key, with no sort step', () => {
		const db = setup();
		const plan = db.prepare(`EXPLAIN QUERY PLAN ${PLATTER_MINUTES_SQL}`).all(0, 1) as { detail: string }[];
		const detail = plan.map(p => p.detail).join(' | ');
		expect(detail).toContain('USING PRIMARY KEY');
		expect(detail).not.toContain('TEMP B-TREE');
	});

	test('keeps only the asked-for drives, in time order, and grades reset, I/O and busy time', () => {
		const db = setup();
		const a = drive(db, '/dev/sda');
		const b = drive(db, '/dev/sdb');
		platter(db, a, 'qirq', NOW, r => ({ ...r, io_ticks: r.bucket_start === NOW - M ? 7 : 0 }));
		platter(db, b, 'iiii');
		const got = platterMinutes(db, { from: NOW - 4 * M, to: NOW }, new Set([a]));
		expect([...got.keys()]).toEqual([a]);
		expect(got.get(a)!.map(m => m.activity)).toEqual(['idle', 'io', 'reset', 'io']);
	});

	test('a week across twenty drives stays fast and reaches its verdict', () => {
		const db = setup();
		const ids = Array.from({ length: 20 }, (_, i) => drive(db, `/dev/sd${String.fromCharCode(97 + i)}`));
		for (const id of ids) platter(db, id, 'qqqqqqqqqi'.repeat(7 * 144));
		const members = ids.map(diskId => ({
			diskId,
			standby: '30',
			standbyChangedAt: null,
			epc: null,
			unsupported: false,
		}));
		const t0 = performance.now();
		const out = observeTimerReset(db, members, NOW, { ...defaults, windowSeconds: 7 * 86_400 });
		const ms = performance.now() - t0;
		expect([...out.values()].map(o => o.outcome)).toEqual(Array(20).fill('io_explains'));
		expect(ms).toBeLessThan(5_000);
	});
});

describe('power-poll coverage', () => {
	test('a tick within the gap extends the span; a later one opens another', () => {
		const db = openMemoryDb();
		recordPowerPoll(db, 1000, 90);
		recordPowerPoll(db, 1030, 90);
		recordPowerPoll(db, 1120, 90);
		recordPowerPoll(db, 1300, 90);
		expect(powerPollSpans(db, 0, 2000)).toEqual([
			{ from: 1000, to: 1120 },
			{ from: 1300, to: 1300 },
		]);
		expect(powerPollSpans(db, 1200, 2000)).toEqual([{ from: 1300, to: 1300 }]);
	});
});

test('elapsed never rounds up', () => {
	expect(elapsed(30)).toBe('30 s');
	expect(elapsed(1890)).toBe('31 min 30 s');
	expect(elapsed(3600)).toBe('1h');
	expect(elapsed(3630)).toBe('1h');
	expect(elapsed(3690)).toBe('1h 1m');
	expect(elapsed(7190)).toBe('1h 59m');
	expect(elapsed(2 * H + 14 * M + 59)).toBe('2h 14m');
});
