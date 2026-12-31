import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '../../../db';
import { upsertConfig } from '../../../db/queries/config';
import { insertPlatterIo } from '../../../db/queries/platterIo';
import { setPoolMonitored } from '../../../db/queries/poolMonitoring';
import { writeRemedyStatus } from '../../../db/queries/remedyStatus';
import { TRUENAS_VERSION_KEY } from '../../../remedies/context';
import type { AlertContext } from '../types';
import { rules } from './index';
import { timerResetRule } from './timerReset';

type Db = ReturnType<typeof openMemoryDb>;
const M = 60;
const NOW = Math.floor(Date.now() / 60_000) * 60;

function recording(db: Db) {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 60);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 60);
	upsertConfig(db, { probe_last_contact: String(NOW) });
}

function drive(db: Db, device: string, pool = 'tank', standby: string | null = '30'): number {
	const id = registerDisk(db, { device, pool, serial: `SERIAL-${device}`, hdd_standby: standby });
	db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 2 * 86_400);
	return id;
}

// One character per minute, the last ending at `end`: `q` idle, `i` I/O, `.` no row.
function platter(db: Db, diskId: number, pattern: string, end = NOW) {
	const start = end - pattern.length * M;
	const rows = [...pattern].flatMap((c, i) => {
		if (c === '.') return [];
		const t = start + i * M;
		const io = c === 'i' ? 3 : 0;
		return [
			{
				bucket_start: t,
				disk_id: diskId,
				reset: false,
				reads: io,
				writes: 0,
				sectors_read: io * 8,
				sectors_written: 0,
				io_ticks: 0,
				sampled_from: t,
				sampled_to: t + M,
			},
		];
	});
	insertPlatterIo(db, rows);
}

// A measured day with I/O every 10 minutes, then `tail`.
const day = (tail: string) => `${'qqqqqqqqqi'.repeat((1440 - tail.length) / 10)}${tail}`;
const quietFor = (minutes: number) => day(`i${'q'.repeat(minutes)}`);

const ctx = (db: Db, extra: Partial<AlertContext> = {}): AlertContext => ({
	db,
	config: Object.fromEntries(
		(db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[]).map(r => [r.key, r.value]),
	),
	now: NOW,
	pollIntervalSeconds: 30,
	...extra,
});

function flagged(db: Db, device = '/dev/sda', pool = 'tank', minutes = 90): number {
	const id = drive(db, device, pool);
	platter(db, id, quietFor(minutes));
	return id;
}

describe('timerResetRule', () => {
	test('raises one warning for a drive with a quiet spinning stretch past the bar', () => {
		const db = openMemoryDb();
		recording(db);
		const id = flagged(db, '/dev/sda', 'tank', 89);
		const drafts = timerResetRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({
			key: `disk:${id}`,
			severity: 'warn',
			diskId: id,
			pool: 'tank',
			title: 'Possible idle timer resets on /dev/sda',
			detail: 'Spinning for at least 1h with no platter I/O. HDD Standby is set to 30 min.',
		});
		expect(drafts[0]!.surface).toBeUndefined();
	});

	test('a pulled drive with old timer-reset evidence stays silent', () => {
		const db = openMemoryDb();
		recording(db);
		const id = flagged(db);
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?').run(NOW - 3600, id);
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('names the longest stretch when several qualify, and only raises once per drive', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, day(`i${'q'.repeat(45)}i${'q'.repeat(130)}i${'q'.repeat(60)}i`));
		const drafts = timerResetRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${id}`]);
		expect(drafts[0]!.detail).toStartWith('Spinning for at least 2h with');
	});

	test('a stretch cut by the 24h window says "at least"', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, 'q'.repeat(1440));
		const [d] = timerResetRule.evaluate(ctx(db));
		expect(d!.detail).toStartWith('Spinning for at least 24h with');
	});

	test('raises per drive, not per pool, and leaves a busy neighbour alone', () => {
		const db = openMemoryDb();
		recording(db);
		const a = flagged(db, '/dev/sda');
		const b = drive(db, '/dev/sdb');
		platter(db, b, 'qqqqqqqqqi'.repeat(144));
		const c = flagged(db, '/dev/sdc', 'pool2');
		expect(
			timerResetRule
				.evaluate(ctx(db))
				.map(d => d.key)
				.sort(),
		).toEqual([`disk:${a}`, `disk:${c}`].sort());
	});

	test('evaluating twice declares the same drafts (the engine dedupes on key)', () => {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		expect(timerResetRule.evaluate(ctx(db))).toEqual(timerResetRule.evaluate(ctx(db)));
	});

	test('does not raise for a drive that slept inside the bar', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, quietFor(89));
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 69 * M);
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('does not raise for a drive with no platter samples in 24h', () => {
		const db = openMemoryDb();
		recording(db);
		drive(db, '/dev/sda');
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('does not raise for a drive whose I/O explains the awake time', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, 'qqqqqqqqqi'.repeat(144));
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test.each([
		['ALWAYS ON', 'ALWAYS ON'],
		['unknown', null],
		['zero', '0'],
		['not a number', 'default'],
	])('HDD Standby %s raises nothing', (_n, standby) => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda', 'tank', standby);
		platter(db, id, quietFor(89));
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('stays silent while the probe is not recording', () => {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		upsertConfig(db, { probe_last_contact: String(NOW - 3600) });
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('ignores a drive in a pool switched off from monitoring', () => {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		setPoolMonitored(db, 'tank', false, NOW);
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('waits out a recent HDD Standby change', () => {
		const db = openMemoryDb();
		recording(db);
		const id = flagged(db);
		db.prepare('UPDATE disks SET hdd_standby_changed_at = ? WHERE id = ?').run(NOW - 20 * M, id);
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('an unsupported drive raises nothing', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		insertState(db, '/dev/sda', 'UNSUPPORTED', 'unsupported', NOW - 60);
		platter(db, id, quietFor(89));
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});
});

describe('timerResetRule — the bar', () => {
	// 30 min timer + 10 min grace + poll + 60 s platter bucket: 41 min 30 s at a 30 s poll.
	test('a stretch under the bar does not raise; one minute more does', () => {
		for (const [minutes, raises] of [
			[41, false],
			[42, true],
		] as const) {
			const db = openMemoryDb();
			recording(db);
			const id = drive(db, '/dev/sda');
			platter(db, id, quietFor(minutes));
			expect(timerResetRule.evaluate(ctx(db)).length).toBe(raises ? 1 : 0);
		}
	});

	test('the bar follows the poll interval handed in by the loop', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, quietFor(42));
		expect(timerResetRule.evaluate(ctx(db, { pollIntervalSeconds: 30 }))).toHaveLength(1);
		expect(timerResetRule.evaluate(ctx(db, { pollIntervalSeconds: 120 }))).toHaveLength(0);
	});

	test('a poll interval longer than the stretch pushes the bar past it', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, quietFor(89));
		expect(timerResetRule.evaluate(ctx(db, { pollIntervalSeconds: 3000 }))).toEqual([]);
	});

	test('with no interval handed in, the configured poll interval applies', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, quietFor(42));
		expect(timerResetRule.evaluate(ctx(db, { pollIntervalSeconds: undefined }))).toHaveLength(1);
		upsertConfig(db, { poll_interval_seconds: '120' });
		expect(timerResetRule.evaluate(ctx(db, { pollIntervalSeconds: undefined }))).toHaveLength(0);
	});

	test('quiet time older than 24h does not count', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		// Quiet from 26h to 23h30 ago, busy since: only 30 min of it is inside the window.
		platter(db, id, `${'q'.repeat(150)}${'qqqqqqqqqi'.repeat(141)}`);
		expect(timerResetRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a recorder a few minutes behind still counts', () => {
		const db = openMemoryDb();
		recording(db);
		const id = drive(db, '/dev/sda');
		platter(db, id, quietFor(89), NOW - 3 * M);
		expect(timerResetRule.evaluate(ctx(db)).map(d => d.diskId)).toEqual([id]);
	});
});

describe('timerResetRule — the spin-down patch link', () => {
	const remedy = { remedy: 'truenas-spindown' };

	function setup(config: Record<string, string>) {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		upsertConfig(db, config);
		return timerResetRule.evaluate(ctx(db));
	}

	test('offered with evidence, System Patches on and a targeted release', () => {
		expect(setup({ [TRUENAS_VERSION_KEY]: 'TS-25.10.7' })[0]!.context).toEqual(remedy);
	});

	test('System Patches switched off: no link', () => {
		expect(
			setup({ [TRUENAS_VERSION_KEY]: 'TS-25.10.7', system_changes_enabled: 'false' })[0]!.context ?? null,
		).toBeNull();
	});

	test('an untargeted release: no link', () => {
		expect(setup({ [TRUENAS_VERSION_KEY]: 'TS-24.10.2' })[0]!.context ?? null).toBeNull();
	});

	test('an unknown release: no link', () => {
		expect(setup({})[0]!.context ?? null).toBeNull();
	});

	test.each([
		['applied_by_spinwatch', true, true, false],
		['applied_by_hand', true, true, false],
		['applied_by_hand', true, false, true],
		['applied_by_spinwatch', false, true, true],
		['lapsed', false, true, true],
		['partial', true, false, true],
		['unknown', null, false, true],
	] as const)('fix %s, in effect %s, confirmed %s: link offered %s', (state, in_effect, confirmed, offered) => {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		upsertConfig(db, { [TRUENAS_VERSION_KEY]: 'TS-25.10.7' });
		const history = { inEffectAt: null, completeAt: null, loadedSeenAt: null };
		writeRemedyStatus(db, 'truenas-spindown', { state, summary: '', facts: [], in_effect, confirmed }, history, NOW);
		const drafts = timerResetRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.context ?? null).toEqual(offered ? remedy : null);
	});

	test('a garbled release string: no link', () => {
		expect(setup({ [TRUENAS_VERSION_KEY]: 'nightly' })[0]!.context ?? null).toBeNull();
	});
});

describe('timerResetRule — it only reads', () => {
	test('evaluating changes nothing in the database', () => {
		const db = openMemoryDb();
		recording(db);
		flagged(db);
		upsertConfig(db, { [TRUENAS_VERSION_KEY]: '25.10.7' });
		const before = Buffer.from(db.serialize());
		expect(timerResetRule.evaluate(ctx(db))).toHaveLength(1);
		expect(Buffer.from(db.serialize()).equals(before)).toBe(true);
	});

	test('its source reaches for no probe client, fetch or socket', () => {
		const src = readFileSync(new URL('./timerReset.ts', import.meta.url), 'utf8');
		expect(src).not.toMatch(/probe-client|fetch\(|socket|smartctl|hdparm/i);
	});

	test('one evaluation reads platter_io once however many drives there are', () => {
		const scans = (n: number) => {
			const db = openMemoryDb();
			recording(db);
			for (let i = 0; i < n; i++) flagged(db, `/dev/sd${i}`);
			let count = 0;
			const prepare = db.prepare.bind(db);
			db.prepare = ((sql: string, ...rest: unknown[]) => {
				if (/FROM\s+platter_io/i.test(sql) && /SELECT/i.test(sql)) count++;
				return (prepare as (...a: unknown[]) => unknown)(sql, ...rest);
			}) as typeof db.prepare;
			timerResetRule.evaluate(ctx(db));
			return count;
		};
		expect(scans(1)).toBeGreaterThan(0);
		expect(scans(4)).toBe(scans(1));
	});
});

describe('registry', () => {
	test('is registered once, after every rule that supersedes it', () => {
		const ids = rules.map(r => r.id);
		expect(ids.filter(id => id === 'timer_reset')).toHaveLength(1);
		for (const r of rules) for (const s of r.supersededBy ?? []) expect(ids.indexOf(s)).toBeGreaterThanOrEqual(0);
		for (const s of timerResetRule.supersededBy ?? []) expect(ids.indexOf(s)).toBeLessThan(ids.indexOf('timer_reset'));
		expect(timerResetRule.supersededBy).toEqual(['standby_disabled', 'pool_member_not_sleeping']);
	});

	test('every superseding rule is registered before the rule it supersedes', () => {
		const ids = rules.map(r => r.id);
		for (const r of rules) for (const s of r.supersededBy ?? []) expect(ids.indexOf(s)).toBeLessThan(ids.indexOf(r.id));
	});
});
