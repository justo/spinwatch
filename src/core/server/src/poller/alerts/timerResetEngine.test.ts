import { describe, expect, test } from 'bun:test';
import { ackAlert, insertState, openMemoryDb, registerDisk } from '../../db';
import { listAlerts } from '../../db/queries/alerts';
import { upsertConfig } from '../../db/queries/config';
import { insertPlatterIo } from '../../db/queries/platterIo';
import { buildSleepInspection } from '../../inspection';
import { runAlertRules } from './engine';
import { standbyDisabledRule } from './rules/standbyDisabled';
import { timerResetRule } from './rules/timerReset';
import type { AlertRule, RuleDraft } from './types';

type Db = ReturnType<typeof openMemoryDb>;
const M = 60;
const NOW = Math.floor(Date.now() / 60_000) * 60;
const DWELL = 600;

function recording(db: Db) {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 3600);
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(NOW - 2 * 86_400, NOW + 3600);
	upsertConfig(db, { probe_last_contact: String(NOW) });
}

function drive(db: Db, device: string, pool = 'tank', standby: string | null = '30'): number {
	const id = registerDisk(db, { device, pool, serial: `SERIAL-${device}`, hdd_standby: standby });
	db.prepare('UPDATE disks SET hdd_standby_changed_at = NULL WHERE id = ?').run(id);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 2 * 86_400);
	return id;
}

function quiet(db: Db, diskId: number, minutes = 300, end = NOW + 3600) {
	const start = end - 1440 * M;
	const tailAt = 1440 - minutes;
	insertPlatterIo(
		db,
		Array.from({ length: 1440 }, (_, i) => {
			const t = start + i * M;
			const io = (i < tailAt && i % 10 === 9) || i === tailAt - 1 ? 3 : 0;
			return {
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
			};
		}),
	);
}

function busy(db: Db, diskId: number) {
	db.prepare('DELETE FROM platter_io WHERE disk_id = ?').run(diskId);
	insertPlatterIo(
		db,
		Array.from({ length: 1440 }, (_, i) => {
			const t = NOW + 3600 - (1440 - i) * M;
			const io = i % 10 === 9 ? 3 : 0;
			return {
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
			};
		}),
	);
}

const stub = (id: string, drafts: () => RuleDraft[]): AlertRule => ({ id, evaluate: drafts });
const disk = (key: number, extra: Partial<RuleDraft> = {}): RuleDraft => ({
	key: `disk:${key}`,
	severity: 'warn',
	title: 'precedence',
	diskId: key,
	pool: 'tank',
	...extra,
});

const active = (db: Db, rule: string) =>
	listAlerts(db)
		.filter(a => a.rule === rule)
		.map(a => a.key)
		.sort();

function pass(db: Db, rules: AlertRule[], now = NOW, extra: object = {}) {
	upsertConfig(db, { probe_last_contact: String(now) });
	db.prepare('UPDATE disks SET last_seen_at = ?').run(now);
	return runAlertRules(db, { rules, now, pollIntervalSeconds: 30, clearDwellSeconds: DWELL, ...extra });
}

describe('timer_reset alerts through the engine', () => {
	test('raises one dashboard warning per flagged drive, once however often it is evaluated', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		expect(pass(db, [timerResetRule])).toEqual({ raised: 1, cleared: 0 });
		expect(pass(db, [timerResetRule])).toEqual({ raised: 0, cleared: 0 });
		const [alert] = listAlerts(db);
		expect(alert).toMatchObject({ key: `timer_reset:disk:${a}`, severity: 'warn', disk_id: a, pool: 'tank' });
		expect(alert!.surface).toBe('global');
	});

	test('an ordinary clear waits for the hysteresis window', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		busy(db, a);

		expect(pass(db, [timerResetRule], NOW + 60)).toEqual({ raised: 0, cleared: 0 });
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${a}`]);
		expect(pass(db, [timerResetRule], NOW + DWELL - 1)).toEqual({ raised: 0, cleared: 0 });
		expect(pass(db, [timerResetRule], NOW + DWELL)).toEqual({ raised: 0, cleared: 1 });
		expect(active(db, 'timer_reset')).toEqual([]);
	});

	test('a flapping condition inside the window keeps one alert and its acknowledgement', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		const id = listAlerts(db)[0]!.id;
		ackAlert(db, id);
		busy(db, a);
		pass(db, [timerResetRule], NOW + 60);
		db.prepare('DELETE FROM platter_io WHERE disk_id = ?').run(a);
		quiet(db, a);
		pass(db, [timerResetRule], NOW + 120);
		const alerts = listAlerts(db);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]!.id).toBe(id);
		expect(alerts[0]!.acked_at).not.toBeNull();
	});
});

describe('timer_reset precedence', () => {
	test.each(['standby_disabled', 'pool_member_not_sleeping'])(
		'%s on the same drive: timer_reset is not raised',
		superseder => {
			const db = openMemoryDb();
			recording(db);
			const a = drive(db, '/dev/sda');
			quiet(db, a);
			pass(db, [stub(superseder, () => [disk(a)]), timerResetRule]);
			expect(active(db, superseder)).toEqual([`${superseder}:disk:${a}`]);
			expect(active(db, 'timer_reset')).toEqual([]);
		},
	);

	test('a superseding alert on another drive leaves this drive alone', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		const b = drive(db, '/dev/sdb');
		quiet(db, a);
		quiet(db, b);
		pass(db, [stub('pool_member_not_sleeping', () => [disk(a)]), timerResetRule]);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${b}`]);
	});

	test('a pool-level superseding alert covers that pool only', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda', 'tank');
		const b = drive(db, '/dev/sdb', 'pool2');
		quiet(db, a);
		quiet(db, b);
		const poolWide = stub('standby_disabled', () => [{ key: 'pool:tank', severity: 'warn', title: 'x', pool: 'tank' }]);
		pass(db, [poolWide, timerResetRule]);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${b}`]);
	});

	test('a pool-level alert for a named pool does not suppress a pool-less drive', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda', '');
		quiet(db, a);
		const poolWide = stub('standby_disabled', () => [{ key: 'pool:tank', severity: 'warn', title: 'x', pool: 'tank' }]);
		pass(db, [poolWide, timerResetRule]);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${a}`]);
	});

	test('an active timer_reset alert clears at once, past the dwell, when a superseding alert arrives', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		const res = pass(db, [stub('pool_member_not_sleeping', () => [disk(a)]), timerResetRule], NOW + 30);
		expect(res.cleared).toBe(1);
		expect(active(db, 'timer_reset')).toEqual([]);
		expect(active(db, 'pool_member_not_sleeping')).toHaveLength(1);
	});

	test('when the superseding alert clears, timer_reset returns in that same pass, with no dwell', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		let on = true;
		const sup = stub('standby_disabled', () => (on ? [disk(a)] : []));
		pass(db, [sup, timerResetRule]);
		expect(active(db, 'timer_reset')).toEqual([]);

		on = false;
		// Inside the superseder's own clear dwell it is still active, so timer_reset stays out.
		pass(db, [sup, timerResetRule], NOW + 60);
		expect(active(db, 'standby_disabled')).toHaveLength(1);
		expect(active(db, 'timer_reset')).toEqual([]);

		pass(db, [sup, timerResetRule], NOW + DWELL);
		expect(active(db, 'standby_disabled')).toEqual([]);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${a}`]);
	});

	test('a superseded alert that returns inside the ack continuity window keeps its acknowledgement', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		let on = false;
		const sup = stub('standby_disabled', () => (on ? [disk(a)] : []));
		pass(db, [sup, timerResetRule]);
		const first = listAlerts(db)[0]!;
		ackAlert(db, first.id);
		on = true;
		pass(db, [sup, timerResetRule], NOW + 30);
		on = false;
		pass(db, [sup, timerResetRule], NOW + 60, { clearDwellSeconds: 0 });
		pass(db, [sup, timerResetRule], NOW + 90, { clearDwellSeconds: 0 });
		const back = listAlerts(db).find(x => x.rule === 'timer_reset')!;
		expect(back.cleared_at).toBeNull();
		expect(back.id).toBe(first.id);
		expect(back.acked_at).not.toBeNull();
	});

	test('real standby_disabled hands over to timer_reset only after the new HDD Standby has had its bar to show itself', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda', 'tank', 'ALWAYS ON');
		quiet(db, a, 600);
		const rules = [standbyDisabledRule, timerResetRule];
		pass(db, rules);
		expect(active(db, 'standby_disabled')).toHaveLength(1);
		expect(active(db, 'timer_reset')).toEqual([]);

		// 30 min timer: flags past 30 + 10 grace + 30 s poll + 60 s bucket = 41 min 30 s after the change.
		const changedAt = NOW + 30;
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL-/dev/sda', hdd_standby: '30' }, changedAt);
		pass(db, rules, changedAt);
		expect(active(db, 'timer_reset')).toEqual([]);
		pass(db, rules, changedAt + DWELL);
		expect(active(db, 'standby_disabled')).toEqual([]);
		expect(active(db, 'timer_reset')).toEqual([]);
		pass(db, rules, changedAt + 41 * M);
		expect(active(db, 'timer_reset')).toEqual([]);
		pass(db, rules, changedAt + 46 * M);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${a}`]);
	});

	test('registered before its superseder, the warning shows for a pass and is then taken back', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		const sup = stub('standby_disabled', () => [disk(a)]);
		pass(db, [timerResetRule, sup]);
		expect(active(db, 'timer_reset')).toHaveLength(1);
		pass(db, [timerResetRule, sup], NOW + 30);
		expect(active(db, 'timer_reset')).toEqual([]);
	});
});

describe('timer_reset and the rest of the alert pass', () => {
	test('a throwing timer_reset rule does not stop other rules or clear its own alerts', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		const boom: AlertRule = {
			id: 'timer_reset',
			evaluate: () => {
				throw new Error('boom');
			},
		};
		const other = stub('other', () => [{ key: 'x', severity: 'info', title: 'other' }]);
		pass(db, [boom, other], NOW + 3600);
		expect(active(db, 'timer_reset')).toEqual([`timer_reset:disk:${a}`]);
		expect(active(db, 'other')).toHaveLength(1);
	});

	test('the loop interval is the one the bar uses', () => {
		const raised = (poll: number) => {
			const db = openMemoryDb();
			recording(db);
			quiet(db, drive(db, '/dev/sda'), 42, NOW);
			return pass(db, [timerResetRule], NOW, { pollIntervalSeconds: poll }).raised;
		};
		expect(raised(30)).toBe(1);
		expect(raised(120)).toBe(0);
	});

	test('rules without supersededBy behave as before: same-drive alerts from other rules coexist', () => {
		const db = openMemoryDb();
		const a = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S1' });
		pass(db, [stub('r1', () => [disk(a)]), stub('r2', () => [disk(a)])]);
		expect(listAlerts(db)).toHaveLength(2);
	});
});

describe('timer_reset churn', () => {
	test('an ongoing stretch is not rewritten on every pass', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a, 600);
		pass(db, [timerResetRule], NOW);
		const first = listAlerts(db)[0]!;
		const res = pass(db, [timerResetRule], NOW + 5 * M);
		const second = listAlerts(db)[0]!;
		expect(second.detail).toBe(first.detail);
		expect(res.raised).toBe(0);
	});

	test('crossing an hour boundary rewrites the alert once', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a, 600);
		pass(db, [timerResetRule], NOW);
		expect(listAlerts(db)[0]!.detail).toStartWith('Spinning for at least 9h with');
		const changes = [30, 45, 59, 60, 61, 75].map(min => pass(db, [timerResetRule], NOW + min * M).raised);
		expect(changes).toEqual([0, 0, 0, 1, 0, 0]);
		expect(listAlerts(db)[0]!.detail).toStartWith('Spinning for at least 10h with');
	});
});

describe('timer_reset alert and the Sleep inspection row', () => {
	test("the raised alert is listed on the drive's timer_reset row, which flags too", () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		const page = buildSleepInspection(db, new Map(), NOW, { pollIntervalSeconds: 30 });
		const row = page.pools
			.flatMap(p => p.disks)
			.find(d => d.disk_id === a)!
			.checks.find(c => c.id === 'timer_reset')!;
		expect(row.verdict).toBe('flag');
		expect(row.alerts).toEqual([{ title: 'Possible idle timer resets on /dev/sda', severity: 'warn' }]);
	});

	test('a cleared alert is no longer listed on the row', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a);
		pass(db, [timerResetRule]);
		busy(db, a);
		pass(db, [timerResetRule], NOW + DWELL);
		const page = buildSleepInspection(db, new Map(), NOW + DWELL, { pollIntervalSeconds: 30 });
		const row = page.pools
			.flatMap(p => p.disks)
			.find(d => d.disk_id === a)!
			.checks.find(c => c.id === 'timer_reset')!;
		expect(row.alerts).toEqual([]);
	});

	test('the row and the alert agree on a bar set by the poll interval', () => {
		const db = openMemoryDb();
		recording(db);
		const a = drive(db, '/dev/sda');
		quiet(db, a, 42, NOW);
		const verdict = (poll: number) => {
			const page = buildSleepInspection(db, new Map(), NOW, { pollIntervalSeconds: poll });
			return page.pools
				.flatMap(p => p.disks)
				.find(d => d.disk_id === a)!
				.checks.find(c => c.id === 'timer_reset')!.verdict;
		};
		const raised = (poll: number) =>
			pass(db, [timerResetRule], NOW, { pollIntervalSeconds: poll }).raised > 0 || active(db, 'timer_reset').length > 0;
		expect(verdict(30)).toBe('flag');
		expect(raised(30)).toBe(true);
		expect(verdict(120)).not.toBe('flag');
	});
});
