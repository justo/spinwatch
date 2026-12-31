import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insertState, openMemoryDb, registerDisk } from '../db';
import { importDatabase } from '../db/maintenance';
import { insertPlatterIo, type PlatterIoBucket, platterMinutes } from '../db/queries/platterIo';
import { EVIDENCE_MINUTES_SQL, evidenceMinutes } from '../db/queries/standbyEvidence';
import { EARLY_STANDBY_WINDOW_SECONDS, earlyStandbyCheck, observeEarlyStandby } from './earlyStandby';
import { bumpDataEpoch } from '../timeline/epoch';
import { loadSleepInspection } from '.';

const M = 60;
const H = 3600;
const D = 86_400;
const NOW = 1_700_000_040; // a minute boundary
const DAYS = 5;
const MINUTES = DAYS * 1440;
const START = NOW - DAYS * D;
// 3h45m apart, so cycles land at a different time of day each time.
const CYCLE = 225;
const CYCLES = MINUTES / CYCLE;

type Db = ReturnType<typeof openMemoryDb>;
type Scenario = {
	standby?: string | null;
	changedAt?: number | null;
	raw?: string;
	start?: (i: number) => number;
	cycles?: number;
	// Idle minutes from the I/O minute to standby in cycle `i`, or null to stay awake until the next.
	sleepAfter?: (i: number) => number | null;
	rows?: (r: PlatterIoBucket, minute: number) => PlatterIoBucket | null;
};

function world(spans: [number, number][] = [[0, MINUTES]]): Db {
	const db = openMemoryDb();
	for (const [from, to] of spans) {
		db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(
			START + from * M,
			START + to * M,
		);
	}
	db.prepare("INSERT INTO config (key, value) VALUES ('probe_last_contact', ?)").run(String(NOW - 10));
	return db;
}

let next = 0;
// One I/O minute, idle, standby, then awake again with the next I/O.
function drive(db: Db, s: Scenario = {}): number {
	const device = `/dev/fake${next++}`;
	const standby = s.standby === undefined ? '30' : s.standby;
	const id = registerDisk(db, { device, pool: 'tank', serial: `SERIAL${next}`, hdd_standby: standby }, START);
	db.prepare('UPDATE disks SET hdd_standby_changed_at = ?, last_seen_at = ? WHERE id = ?').run(
		s.changedAt ?? null,
		NOW,
		id,
	);
	insertState(db, device, 'ACTIVE', 'spinning', START - H);
	const io = new Set<number>();
	for (let i = 0; i < (s.cycles ?? CYCLES); i++) {
		const m = s.start?.(i) ?? i * CYCLE + 5;
		io.add(m);
		if (i > 0) insertState(db, device, 'ACTIVE', 'spinning', START + m * M + 40);
		const after = (s.sleepAfter ?? (() => 10))(i);
		if (after !== null) insertState(db, device, s.raw ?? 'STANDBY', 'sleep', START + (m + 1 + after) * M + 20);
	}
	const rows: PlatterIoBucket[] = [];
	for (let m = 0; m < MINUTES; m++) {
		const at = START + m * M;
		const n = io.has(m) ? 3 : 0;
		const row = {
			bucket_start: at,
			disk_id: id,
			reset: false,
			reads: n,
			writes: 0,
			sectors_read: n * 8,
			sectors_written: 0,
			io_ticks: n * 5,
			sampled_from: at - 2,
			sampled_to: at + M - 2,
		};
		const kept = s.rows ? s.rows(row, m) : row;
		if (kept) rows.push(kept);
	}
	insertPlatterIo(db, rows);
	return id;
}

type Look = { recording?: boolean; unsupported?: boolean; now?: number; poll?: number };
async function look(db: Db, id: number, o: Look = {}) {
	const now = o.now ?? NOW;
	const d = db.prepare('SELECT hdd_standby, hdd_standby_changed_at AS at FROM disks WHERE id = ?').get(id) as {
		hdd_standby: string | null;
		at: number | null;
	};
	const member = { diskId: id, standby: d.hdd_standby, standbyChangedAt: d.at, unsupported: o.unsupported ?? false };
	const opts = { pollIntervalSeconds: o.poll ?? 30, recording: o.recording ?? true };
	const seen = (await observeEarlyStandby(db, [member], now, opts)).get(id)!;
	const check = earlyStandbyCheck(seen, now);
	return { ...seen, check, fact: (label: string) => check.facts.find(f => f.label === label)?.value };
}
const run = (s: Scenario, spans?: [number, number][]) => {
	const db = world(spans);
	return look(db, drive(db, s));
};
// Minutes into a cycle's idle period.
const idleMinute = (m: number) => (m % CYCLE) - 6;

describe('early standby', () => {
	test.each(['30', '60'])('repeated standby after 10 minutes is reported against %s', async standby => {
		const r = await run({ standby });
		expect(r.outcome).toBe('repeated_early');
		expect(r.check).toMatchObject({ id: 'early_standby', verdict: 'info', issues: [], alerts: [] });
		expect(r.check.remedy).toBeUndefined();
		expect(r.check.summary).toBe(
			`Usually reports standby 8–12 min after the last I/O, not the ${standby} min set in TrueNAS. SpinWatch can’t tell whether the drive, a script or a schedule is behind it.`,
		);
		expect(r.fact(`Early (under ${standby === '30' ? 20 : 40} min)`)).toBe(`${CYCLES}, all with similar timing`);
	});

	test('the copy claims neither a motor state nor a cause', async () => {
		const { summary } = (await run({})).check;
		expect(summary).not.toMatch(/APM|EPC|RPM|spun|spinn|motor|asleep|stopped/i);
		const apm = earlyStandbyCheck(await run({}), NOW, '1');
		expect(`${apm.summary} ${apm.remedy!.text}`).not.toMatch(/RPM|spun|spinn|motor|asleep|stopped/i);
	});

	describe('APM', () => {
		const shown = async (s: Scenario, set: { apm?: string; model?: string; epc?: object }) => {
			const db = world();
			const id = drive(db, { standby: '60', ...s });
			db.prepare('UPDATE disks SET adv_power_mgmt = ?, model = ?, epc = ? WHERE id = ?').run(
				set.apm ?? null,
				set.model ?? null,
				set.epc ? JSON.stringify(set.epc) : null,
				id,
			);
			const { pools } = await loadSleepInspection(db, NOW, { pollIntervalSeconds: 30 });
			return pools[0]!.disks[0]!.checks.find(c => c.id === 'early_standby')!;
		};
		const z = (minutes: number) => ({ supported: true, standby_z: { enabled: true, ms: minutes * 60_000 } });
		const named = { verdict: 'flag', alerts: [], remedy: { text: expect.stringContaining('Set APM to 128') } };

		test.each(['1', '64', '127'])('warns when APM level %s could explain early standby', async apm => {
			const c = await shown({}, { apm });
			expect(c).toMatchObject(named);
			expect(c.remedy?.text).toContain('try 192 or disable APM');
			expect(c.summary).toBe(
				`Usually reports standby 8–12 min after the last I/O, not the 60 min set in TrueNAS. APM level ${apm} may be why. Levels below 128 let a drive enter standby on its own timer.`,
			);
		});

		test('a Standby Z timer matching HDD Standby does not clear APM', async () => {
			expect(await shown({}, { apm: '1', epc: z(60) })).toMatchObject(named);
		});

		test.each([
			['APM is off', { apm: 'DISABLED' }],
			['APM is set to 128', { apm: '128' }],
			['APM is set to 192', { apm: '192' }],
			['TrueNAS reported no level', {}],
			['the model is known for EPC alone', { apm: '1', model: 'ST18000NT001-3NF101' }],
			['the drive has a shorter Standby Z timer', { apm: '1', epc: z(10) }],
		])('it is not named when %s', async (_, set) => {
			const c = await shown({}, set);
			expect(c.verdict).toBe('info');
			expect(c.summary).toContain('SpinWatch can’t tell');
			expect(c.remedy).toBeUndefined();
		});

		// The pattern outlives an APM change by up to a week.
		test('it is not named once the latest standby waited for HDD Standby', async () => {
			const c = await shown({ sleepAfter: i => (i === CYCLES - 1 ? 60 : 10) }, { apm: '127' });
			expect(c.verdict).toBe('info');
			expect(c.remedy).toBeUndefined();
		});

		test('it is not named without a pattern', async () => {
			expect((await shown({ sleepAfter: () => 60 }, { apm: '1' })).remedy).toBeUndefined();
		});
	});

	// `fit` standbys after 10 min and `other` after 2, then quiet periods the drive stayed awake through.
	const mix = (every: number, fit: number, other: number, longer: number) =>
		run({
			standby: '60',
			start: i => i * every + 5,
			cycles: fit + other + longer,
			sleepAfter: i => (i < fit ? 10 : i < fit + other ? 2 : null),
		});

	test('most quiet periods ending early is a pattern, naming the ones that did not', async () => {
		const r = await mix(150, 35, 4, 8);
		expect(r).toMatchObject({ outcome: 'repeated_early', timing: { fitting: 35, compared: 39, longer: 8 } });
		expect(r.check).toMatchObject({ verdict: 'info' });
		expect(r.check.summary).toContain('set in TrueNAS. It also stayed awake through 8 longer quiet periods. SpinWatch');
	});

	test.each([
		['a few among many', 28, 247],
		['an even split', 225, 5],
	])('%s longer quiet periods is not a pattern', async (_, every, longer) => {
		const r = await mix(every, 5, 0, longer);
		expect(r).toMatchObject({ outcome: 'regular_onsets_only', timing: { fitting: 5, compared: 5, longer } });
		expect(r.check.verdict).toBe('unknown');
		expect(r.check.summary).toBe(
			`Reported standby 8–12 min after the last I/O 5 times in the last 5 days, but stayed awake through ${longer} longer quiet periods, so this is not its usual timing.`,
		);
		expect(r.fact('Quiet over 16 min, still awake')).toBe(`${longer} times`);
	});

	test('one interrupted quiet period counts once, however many pieces it is in', async () => {
		const cut = (m: number) => m % CYCLE > 20 && m % 25 === 0;
		const r = await run({
			sleepAfter: i => (i === 9 ? null : 10),
			rows: (x, m) => (Math.floor(m / CYCLE) === 9 && cut(m) ? null : x),
		});
		expect(r).toMatchObject({ outcome: 'repeated_early', timing: { longer: 1 } });
	});
});

test('four matching early standbys are too few to establish a pattern', async () => {
	const r = await run({ cycles: 5, rows: (x, m) => (m < CYCLE && idleMinute(m) === 5 ? null : x) });
	expect(r).toMatchObject({ outcome: 'some_early', timing: { compared: 4, fitting: 4 } });
	expect(r.fact('Early (under 20 min)')).toBe('4, all with similar timing');
	expect(r.check.summary).toContain('A pattern needs at least 5 early standbys with similar timing.');
});

test('with slow polling, a regular early standby is not called irregular', async () => {
	const db = world();
	const r = await look(db, drive(db, { standby: '60' }), { poll: 300 });
	expect(r).toMatchObject({ outcome: 'some_early', check: { verdict: 'unknown' } });
	expect(r.check.summary).toContain('too far apart to tell if the timing is regular');
	expect(r.check.summary).not.toContain('without a regular pattern');
});

describe('not early', () => {
	test('a standby 15 minutes early is not called on time', async () => {
		const r = await run({ standby: '60', sleepAfter: () => 45 });
		expect(r.check.summary).toBe(
			`None of ${CYCLES} timed standbys in the last 5 days clearly came within 40 min of the last I/O. HDD Standby is 60 min.`,
		);
	});

	test.each([
		['on time', '30', 30],
		['a 10 minute timer kept', '10', 10],
		['a few minutes of slack', '30', 25],
	])('%s', async (_, standby, after) => {
		const r = await run({ standby, sleepAfter: () => after });
		expect(r).toMatchObject({ outcome: 'none_early', check: { verdict: 'none' } });
	});

	test('busy time that moved no data may have restarted the timer, so standby after it is too close to call', async () => {
		const r = await run({
			sleepAfter: () => 30,
			rows: (x, m) => (idleMinute(m) === 15 ? { ...x, io_ticks: 9 } : x),
		});
		expect(r).toMatchObject({ outcome: 'undecided', timing: { early: 0, late: 0 }, check: { verdict: 'unknown' } });
	});

	test('scattered early standbys are not a pattern', async () => {
		const r = await run({ sleepAfter: i => [1, 4, 7, 10, 13, 16][i % 6]! });
		expect(r).toMatchObject({ outcome: 'some_early', check: { verdict: 'unknown' } });
		expect(r.check.summary).toContain('without a regular pattern');
	});

	// The evidence is the same as a drive timer's on regular use, so the copy has to carry the doubt.
	test.each([
		['once', [200]],
		['twice', [200, 900]],
	])('use %s a day is reported, naming a schedule as one explanation', async (_, at) => {
		const start = (i: number) => Math.floor(i / at.length) * 1440 + at[i % at.length]!;
		const r = await run({ start, cycles: at.length * DAYS });
		expect(r).toMatchObject({ outcome: 'repeated_early', check: { verdict: 'info' } });
		expect(r.check.summary).toContain('a schedule is behind it');
	});

	test('hdparm-style SLEEP and Standby Y are not the HDD Standby timer', async () => {
		expect(await run({ raw: 'SLEEP' })).toMatchObject({ outcome: 'few_standbys', standbys: 0 });
		expect(await run({ raw: 'STANDBY_Y' })).toMatchObject({ outcome: 'few_standbys', standbys: 0 });
		expect((await run({ raw: 'STANDBY_Z' })).outcome).toBe('repeated_early');
	});

	test('under five standbys, no verdict and no platter read', async () => {
		const r = await run({ cycles: 4 });
		expect(r).toMatchObject({ outcome: 'few_standbys', timing: null, check: { verdict: 'unknown', facts: [] } });
	});
});

describe('missing evidence', () => {
	test('missed power polls inside idle periods leave standbys untimed, never early', async () => {
		const spans = Array.from({ length: CYCLES }, (_, i): [number, number] => [i * CYCLE + 12, (i + 1) * CYCLE + 8]);
		const r = await run({ sleepAfter: () => 60 }, spans);
		expect(r).toMatchObject({ outcome: 'few_timed', timing: { early: 0 }, check: { verdict: 'unknown' } });
		expect(r.fact('Standbys not timed')).toContain('missing power-state reads');
	});

	test('an hour cut to a few measured minutes is not early', async () => {
		const r = await run({
			sleepAfter: () => 60,
			rows: (x, m) => (idleMinute(m) >= 5 && idleMinute(m) < 50 ? null : x),
		});
		expect(r).toMatchObject({ outcome: 'few_timed', timing: { early: 0 } });
	});

	test('a few timed standbys do not speak for the rest', async () => {
		const r = await run({ rows: (x, m) => (Math.floor(m / CYCLE) % 5 > 1 && idleMinute(m) === 5 ? null : x) });
		expect(r).toMatchObject({ outcome: 'few_timed', timing: { pattern: 'repeated_early' } });
		expect(r.fact('Early standby')).toBeUndefined();
	});

	test('a restart gap costs only the standby it falls in', async () => {
		const r = await run({}, [
			[0, 1000],
			[1137, MINUTES],
		]);
		expect(r).toMatchObject({ outcome: 'repeated_early', unmeasured: { count: 1, why: ['unobserved'] } });
	});

	test('standbys from before platter recording began are left out, as after an upgrade', async () => {
		const r = await run({ rows: (x, m) => (m < MINUTES / 2 ? null : x) });
		expect(r.outcome).toBe('repeated_early');
		expect(r.standbys).toBeLessThanOrEqual(CYCLES / 2);
		expect(r.window.from).toBe(START + (MINUTES / 2) * M);
	});

	test('no platter I/O or no power polls at all, as with an older probe', async () => {
		expect(await run({ rows: () => null })).toMatchObject({ outcome: 'no_platter', check: { verdict: 'unknown' } });
		expect(await run({}, [])).toMatchObject({ outcome: 'no_platter', check: { verdict: 'unknown' } });
	});

	test('a paused probe reaches no verdict but keeps its evidence', async () => {
		const db = world();
		const r = await look(db, drive(db), { recording: false });
		expect(r).toMatchObject({ outcome: 'not_recording', check: { verdict: 'unknown' } });
		expect(r.fact('Early (under 20 min)')).toBeDefined();
	});
});

describe('the timer', () => {
	test('standbys under an earlier setting are never judged against today’s', async () => {
		const changedAt = START + 2 * D;
		const r = await run({ changedAt, sleepAfter: i => (i * CYCLE < 2 * 1440 ? 10 : 30) });
		expect(r).toMatchObject({ outcome: 'none_early', timing: { early: 0 }, window: { from: changedAt } });
		expect(await run({ changedAt: NOW - H })).toMatchObject({ outcome: 'few_standbys' });
	});

	test('an idle period that straddles the change is not compared', async () => {
		const r = await run({ changedAt: START + (10 * CYCLE + 9) * M });
		expect(r.timing!.compared).toBe(CYCLES - 11);
		expect(r.standbys).toBe(CYCLES - 10);
	});

	test('a longer window on another drive does not bring back I/O from before the change', async () => {
		const db = world();
		const changedAt = START + (10 * CYCLE + 9) * M;
		const [changed, other] = [drive(db, { changedAt, sleepAfter: i => (i === 9 ? null : 10) }), drive(db)];
		// Awake since the cycle before, so only the change separates this I/O from its standby.
		db.prepare('DELETE FROM disk_states WHERE disk_id = ? AND recorded_at = ?').run(
			changed,
			START + (10 * CYCLE + 5) * M + 40,
		);
		const members = [
			{ diskId: changed, standby: '30', standbyChangedAt: changedAt, unsupported: false },
			{ diskId: other, standby: '30', standbyChangedAt: null, unsupported: false },
		];
		const seen = await observeEarlyStandby(db, members, NOW, { pollIntervalSeconds: 30, recording: true });
		expect(seen.get(changed)!.timing!.compared).toBe(CYCLES - 11);
		expect(seen.get(other)!.timing!.compared).toBe(CYCLES);
	});

	test('a change stamped in the future compares nothing', async () => {
		expect(await run({ changedAt: NOW + D })).toMatchObject({ outcome: 'few_standbys', standbys: 0 });
	});

	test.each([
		[null, 'no_standby', 'none'],
		['nonsense', 'no_standby', 'none'],
		['0', 'no_standby', 'none'],
		['ALWAYS ON', 'always_on', 'none'],
		['5', 'short_timer', 'none'],
	] as const)('HDD Standby %p is not judged', async (standby, outcome, verdict) => {
		expect(await run({ standby })).toMatchObject({ outcome, timing: null, check: { verdict } });
	});

	test('a non-ATA drive is not judged', async () => {
		const db = world();
		expect(await look(db, drive(db), { unsupported: true })).toMatchObject({ outcome: 'unsupported', timing: null });
	});
});

test('each drive on the page is judged from its own minutes, and nothing is written', async () => {
	const db = world();
	const ids = [drive(db), drive(db, { sleepAfter: () => 30 }), drive(db, { standby: 'ALWAYS ON' })];
	db.exec('PRAGMA query_only = 1');
	const { disks } = (await loadSleepInspection(db, NOW, { pollIntervalSeconds: 30 })).pools[0]!;
	const verdictOf = (id: number) => disks.find(d => d.disk_id === id)!.checks.find(c => c.id === 'early_standby')!;
	expect(ids.map(id => verdictOf(id).verdict)).toEqual(['info', 'none', 'none']);
});

test('the window ignores older history', async () => {
	const db = world();
	const r = await look(db, drive(db), { now: NOW + EARLY_STANDBY_WINDOW_SECONDS - D });
	expect(r.window.from).toBe(NOW - D);
	expect(r.standbys).toBeLessThan(8);
});

describe('recency', () => {
	test('a drive that stops reaching standby shows how old the pattern is', async () => {
		const r = await run({ cycles: 16 });
		expect(r.check.verdict).toBe('info');
		expect(r.fact('Last one that fit')).toBe('2 days ago');
	});

	test.each([
		[7 * D - 90, 'in the last 7 days'],
		[7 * D - 2 * H, 'in the last 6 days'],
		[30 * H + 5 * M, 'in the last 30h'],
	])('a window of %p seconds is stated as it is', async (span, expected) => {
		const seen = await run({});
		const o = { ...seen, window: { from: NOW - 90 - span, to: NOW - 90 } };
		const timed = earlyStandbyCheck(o, NOW).facts.find(f => f.label === 'Standbys timed')!;
		expect(timed.value).toBe(`${CYCLES} of ${CYCLES} ${expected}`);
	});

	test('a window cut by the HDD Standby stamp states its length, since a first report stamps it too', async () => {
		const r = await run({ changedAt: START + 2 * D });
		expect(r.fact('Standbys timed')).toEndWith('in the last 3 days');
	});
});

describe('the page', () => {
	const row = async (page: ReturnType<typeof loadSleepInspection>, id: number) =>
		(await page).pools[0]!.disks.find(d => d.disk_id === id)!.checks.find(c => c.id === 'early_standby')!;
	const load = (db: Db) => loadSleepInspection(db, NOW, { pollIntervalSeconds: 30 });

	test('a timer changed while the page was loading is not judged on the old one', async () => {
		const db = world();
		const [changed, other] = [drive(db), drive(db)];
		const page = load(db);
		db.prepare('UPDATE disks SET hdd_standby = ?, hdd_standby_changed_at = ? WHERE id = ?').run('10', NOW, changed);
		expect(await row(page, changed)).toMatchObject({ verdict: 'unknown', facts: [] });
		expect(await row(page, other)).toMatchObject({ verdict: 'info' });
	});

	// Row ids start at 1 in every database, so an unrelated drive can match on id, timer and change time.
	test.each([
		['the same', 0],
		['a later', 3600],
	])('a restore reaching %s time while the page was loading is not mixed', async (_, ahead) => {
		const dir = mkdtempSync(join(tmpdir(), 'early-standby-'));
		try {
			const other = world();
			const id = drive(other, { sleepAfter: () => 30 });
			other.prepare('UPDATE power_poll_spans SET last_at = last_at + ?').run(ahead);
			const file = join(dir, 'backup.db');
			writeFileSync(file, other.serialize());

			const db = world();
			expect(drive(db)).toBe(id);
			expect(await row(load(db), id)).toMatchObject({ verdict: 'info' });
			const page = load(db);
			// What the import route does, in one synchronous run.
			importDatabase(db, file);
			bumpDataEpoch();
			expect(await row(page, id)).toMatchObject({ verdict: 'unknown', facts: [] });
			expect(await row(load(db), id)).toMatchObject({ verdict: 'none' });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('overlapping loads share statements without sharing windows', async () => {
		const db = world();
		drive(db);
		const at = (now: number) => loadSleepInspection(db, now, { pollIntervalSeconds: 30 });
		const [today, earlier] = [await at(NOW), await at(NOW - 2 * D)];
		expect(today).not.toEqual(earlier);
		expect(await Promise.all([at(NOW), at(NOW - 2 * D)])).toEqual([today, earlier]);
	});

	test('a database closed while the page was loading fails that load only', async () => {
		const db = world();
		drive(db);
		const page = load(db);
		db.close();
		await expect(page).rejects.toThrow();
		const next = world();
		const id = drive(next);
		expect(await row(load(next), id)).toMatchObject({ verdict: 'info' });
	});
});

describe('evidenceMinutes', () => {
	test('gives each drive the same minutes the alert pass reads, whatever the slices and sample times', async () => {
		const db = world();
		const ragged = (salt: number) => (x: PlatterIoBucket, m: number) =>
			(m * salt) % 101 === 0
				? null
				: {
						...x,
						reset: (m * salt) % 103 === 0,
						io_ticks: (m * salt) % 7 === 0 ? 4 : x.io_ticks,
						sampled_from: x.sampled_from - ((m + salt) % 11 === 0 ? 1 : 0),
					};
		const ids = [3, 5, 8].map(salt => drive(db, { rows: ragged(salt) }));
		const skipped = drive(db);
		const window = { from: START + 77, to: NOW - 61 };
		const got = await evidenceMinutes(db, window, ids);
		const expected = platterMinutes(db, window, new Set(ids));
		expect(got.has(skipped)).toBe(false);
		for (const id of ids) {
			expect(got.get(id)!.map(({ transfer: _, ...m }) => m)).toEqual(expected.get(id)!);
			expect(got.get(id)!.filter(m => m.transfer).length).toBeGreaterThan(CYCLES - 4);
		}
	});

	test('lets other work run before it finishes', async () => {
		const db = world();
		const id = drive(db);
		let turns = 0;
		let done = false;
		const tick = () => {
			turns++;
			if (!done) setImmediate(tick);
		};
		setImmediate(tick);
		await evidenceMinutes(db, { from: START, to: NOW }, [id]);
		done = true;
		expect(turns).toBeGreaterThan(20);
	});

	test('is one ordered scan of the primary key, with no sort step', () => {
		const plan = openMemoryDb().prepare(`EXPLAIN QUERY PLAN ${EVIDENCE_MINUTES_SQL}`).all(0, 1, '[1]');
		const detail = (plan as { detail: string }[]).map(p => p.detail).join(' | ');
		expect(detail).toContain('platter_io USING PRIMARY KEY');
		expect(detail).not.toContain('TEMP B-TREE');
	});
});
