import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { insertWake, openMemoryDb, registerDisk } from '../db';
import { migrations, runMigrations } from '../db/migrations';
import { listMarkers, recordMarker } from '../db/queries/changeMarkers';
import { upsertConfig } from '../db/queries/config';
import { DAY } from './comparison';
import { compareAroundMarker, observedCoverage } from './load';

const H = 3600;
const NOW = 1_800_000_000;

function setup() {
	const db = openMemoryDb();
	const ids: Record<string, number> = {};
	for (const [label, pool, device] of [
		['tank-1', 'tank', '/dev/sda'],
		['tank-2', 'tank', '/dev/sdb'],
		['backup-1', 'backup', '/dev/sdc'],
	] as const) {
		ids[label] = registerDisk(db, { device, pool, serial: `SERIAL-${label}`, label });
	}
	db.prepare('UPDATE pool_memberships SET joined_at = ?').run(NOW - 60 * DAY);
	return { db, ids };
}

const state = (db: Database, diskId: number, at: number, tier: string) =>
	db
		.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, ?, ?, ?)')
		.run(diskId, tier.toUpperCase(), tier, at);
const span = (db: Database, from: number, to: number) =>
	db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(from, to);
const poolMarker = (db: Database, at: number, pool = 'tank') =>
	recordMarker(db, { at, kind: 'operator', source: 'operator', scope: { type: 'pool', pool }, label: 'changed' })!;

// tank-1 before `at`: awake 18h of every 24 with 6 wakes a day; after: asleep 21h with 2.
function improvement(db: Database, diskId: number, at: number, days: number) {
	for (let d = -days; d < days; d++) {
		const day = at + d * DAY;
		const before = d < 0;
		const naps = before ? 6 : 2;
		const awake = before ? 3 * H : 1.5 * H;
		for (let k = 0; k < naps; k++) {
			const t = day + k * (DAY / naps);
			state(db, diskId, t, 'spinning');
			state(db, diskId, t + awake, 'sleep');
			insertWake(db, {
				device: '/dev/sda',
				pool: 'tank',
				woken_at: t,
				attributions: [
					{
						process_name: before ? 'middlewared' : 'rclone',
						pool: 'tank',
						read_count: 1,
						write_count: 0,
						first_event_at: t - 5,
						last_event_at: t - 1,
						confidence: 'high',
						is_primary: true,
					},
				],
			});
		}
	}
}

describe('compareAroundMarker', () => {
	test('a drive marker compares its pool, with every member, and the drive', () => {
		const { db, ids } = setup();
		const at = NOW - 10 * DAY;
		span(db, NOW - 30 * DAY, NOW);
		improvement(db, ids['tank-1']!, at, 7);
		state(db, ids['tank-2']!, NOW - 30 * DAY, 'sleep');
		const id = recordMarker(db, {
			at,
			kind: 'hdd_standby_changed',
			source: 'detected',
			scope: { type: 'drive', disk_id: ids['tank-1']!, pool: 'tank' },
			label: 'HDD Standby 10 min → 30 min',
		})!;

		const c = compareAroundMarker(db, id, { now: NOW })!;
		expect(c.window_seconds).toBe(7 * DAY);
		// tank-1's history starts exactly a week before, so the data limit ties the default.
		expect(c.limited_by).toEqual(['default', 'data']);
		expect(c.coverage).toBe('power_poll');
		expect(c.subjects.map(s => `${s.kind}:${s.name}`)).toEqual(['pool:tank', 'drive:tank-1']);

		const [pool, drive] = c.subjects;
		expect(drive!.before.asleep_share).toBeCloseTo(0.25);
		expect(drive!.after.asleep_share).toBeCloseTo(1 - 3 / 24);
		expect(drive!.before.wakes_per_day).toBe(6);
		expect(drive!.after.wakes_per_day).toBe(2);
		expect(drive!.causes.map(x => [x.process, x.before, x.after])).toEqual([
			['middlewared', 42, 0],
			['rclone', 0, 14],
		]);
		// tank-2 sleeps throughout, so the pool sleeps exactly when tank-1 does.
		expect(pool!.after.asleep_share).toBeCloseTo(drive!.after.asleep_share!);
	});

	test('a coverage gap is left out of both the asleep share and the wake rate', () => {
		const { db, ids } = setup();
		const at = NOW - 3 * DAY;
		state(db, ids['backup-1']!, NOW - 10 * DAY, 'spinning');
		state(db, ids['backup-1']!, at, 'sleep');
		// Two days of the before window unobserved: spinning was carried through it.
		span(db, NOW - 10 * DAY, at - 3 * DAY);
		span(db, at - DAY, NOW);
		insertWake(db, { device: '/dev/sdc', pool: 'backup', woken_at: at - 2 * DAY });
		insertWake(db, { device: '/dev/sdc', pool: 'backup', woken_at: at - 12 * H });
		const id = poolMarker(db, at, 'backup');

		const c = compareAroundMarker(db, id, { now: NOW, requestedSeconds: 3 * DAY })!;
		const pool = c.subjects[0]!;
		expect(pool.before.covered_seconds).toBe(DAY);
		expect(pool.before.wakes).toBe(1);
		expect(pool.before.wakes_per_day).toBe(1);
		expect(pool.after.asleep_share).toBe(1);
	});

	test('a marker near the retention edge compares only what retention kept', () => {
		const { db, ids } = setup();
		upsertConfig(db, { retention_days: '10' });
		span(db, NOW - 20 * DAY, NOW);
		state(db, ids['backup-1']!, NOW - 20 * DAY, 'spinning');
		const id = poolMarker(db, NOW - 9.5 * DAY, 'backup');
		const c = compareAroundMarker(db, id, { now: NOW })!;
		expect(c.window_seconds).toBe(0.5 * DAY);
		expect(c.limited_by).toEqual(['data']);
		expect(c.short).toBe(true);
	});

	test('a marker before any data has nothing to compare', () => {
		const { db } = setup();
		span(db, NOW - DAY, NOW);
		const id = poolMarker(db, NOW - 2 * DAY, 'backup');
		const c = compareAroundMarker(db, id, { now: NOW })!;
		expect(c.window_seconds).toBe(0);
		expect(c.subjects).toEqual([]);
		expect(c.coverage).toBe('none');
	});

	test('a marker under a day old is short, with equal windows of the time since', () => {
		const { db, ids } = setup();
		span(db, NOW - 10 * DAY, NOW);
		state(db, ids['backup-1']!, NOW - 10 * DAY, 'spinning');
		const id = poolMarker(db, NOW - 6 * H, 'backup');
		const c = compareAroundMarker(db, id, { now: NOW })!;
		expect(c.window_seconds).toBe(6 * H);
		expect(c.limited_by).toEqual(['now']);
		expect(c.short).toBe(true);
		expect(c.subjects[0]!.after.to).toBe(NOW);
	});

	test('multiple markers: a change on the same pool caps the window, one elsewhere does not', () => {
		const { db, ids } = setup();
		span(db, NOW - 30 * DAY, NOW);
		for (const d of Object.values(ids)) state(db, d, NOW - 30 * DAY, 'spinning');
		const first = poolMarker(db, NOW - 12 * DAY);
		const second = poolMarker(db, NOW - 9 * DAY);
		poolMarker(db, NOW - 10 * DAY, 'backup');
		// Same change seen twice: a detected marker minutes after the operator's.
		recordMarker(db, {
			at: NOW - 9 * DAY + 120,
			kind: 'hdd_standby_changed',
			source: 'detected',
			scope: { type: 'drive', disk_id: ids['tank-2']!, pool: 'tank' },
			label: 'HDD Standby 10 min → 30 min',
		});

		const a = compareAroundMarker(db, first, { now: NOW })!;
		expect(a.window_seconds).toBe(3 * DAY);
		expect(a.limited_by).toEqual(['marker']);
		const b = compareAroundMarker(db, second, { now: NOW })!;
		expect(b.window_seconds).toBe(3 * DAY);
		expect(b.subjects.map(s => s.name)).toEqual(['tank', 'tank-1', 'tank-2']);
	});

	test('a system marker compares every monitored pool', () => {
		const { db, ids } = setup();
		span(db, NOW - 30 * DAY, NOW);
		for (const d of Object.values(ids)) state(db, d, NOW - 30 * DAY, 'sleep');
		db.prepare("INSERT INTO disabled_pools (pool) VALUES ('backup')").run();
		const id = recordMarker(db, {
			at: NOW - 5 * DAY,
			kind: 'remedy_entered',
			source: 'detected',
			scope: { type: 'system' },
			label: 'Spin-down workaround in effect',
		})!;
		const c = compareAroundMarker(db, id, { now: NOW })!;
		expect(c.subjects.filter(s => s.kind === 'pool').map(s => s.name)).toEqual(['tank']);
		expect(c.subjects[0]!.before.asleep_share).toBe(1);
	});

	test('unknown marker', () => {
		expect(compareAroundMarker(setup().db, 999)).toBeNull();
	});
});

describe('observedCoverage', () => {
	test('daemon sessions stand in before the first power-poll span (#409)', () => {
		const { db } = setup();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 10 * DAY, NOW);
		span(db, NOW - 2 * DAY, NOW);
		const c = observedCoverage(db, NOW - 4 * DAY, NOW);
		expect(c.source).toBe('mixed');
		expect(c.intervals).toEqual([
			{ from: NOW - 4 * DAY, to: NOW - 2 * DAY },
			{ from: NOW - 2 * DAY, to: NOW },
		]);
		expect(observedCoverage(db, NOW - DAY, NOW).source).toBe('power_poll');
		expect(observedCoverage(db, NOW - 8 * DAY, NOW - 5 * DAY).source).toBe('daemon_sessions');
	});
});

describe('HDD Standby markers', () => {
	test('registerDisk records a change, but not a first report or a missing value', () => {
		const db = openMemoryDb();
		const reg = (hdd_standby: string | null) =>
			registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1', label: 'tank-1', hdd_standby });
		const id = reg('10');
		reg(null);
		reg('10');
		expect(listMarkers(db, 0, Number.MAX_SAFE_INTEGER)).toEqual([]);
		reg('30');
		const [m] = listMarkers(db, 0, Number.MAX_SAFE_INTEGER);
		expect(m).toMatchObject({
			kind: 'hdd_standby_changed',
			source: 'detected',
			scope: { type: 'drive', disk_id: id, pool: 'tank' },
			label: 'HDD Standby 10 min → 30 min',
		});
		const stamped = db.prepare('SELECT hdd_standby_changed_at AS t FROM disks WHERE id = ?').get(id) as { t: number };
		expect(m!.at).toBe(stamped.t);
	});

	test('the migration backfills stamped changes, skipping first reports', () => {
		const db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		runMigrations(
			db,
			migrations.filter(m => m.id < 16),
		);
		const disk = (serial: string, created: number, changed: number) =>
			db
				.prepare(
					"INSERT INTO disks (serial, created_at, hdd_standby, hdd_standby_changed_at) VALUES (?, ?, '30', ?) RETURNING id",
				)
				.get(serial, created, changed) as { id: number };
		const changed = disk('SERIAL1', NOW - 30 * DAY, NOW - 5 * DAY);
		disk('SERIAL2', NOW - 2 * DAY, NOW - 2 * DAY);
		db.prepare("INSERT INTO pool_memberships (disk_id, pool, device) VALUES (?, 'tank', '/dev/sda')").run(changed.id);

		runMigrations(db);
		runMigrations(db);
		expect(listMarkers(db, 0, Number.MAX_SAFE_INTEGER)).toMatchObject([
			{
				at: NOW - 5 * DAY,
				kind: 'hdd_standby_changed',
				scope: { type: 'drive', disk_id: changed.id, pool: 'tank' },
				label: 'HDD Standby changed to 30 min',
			},
		]);
	});
});
