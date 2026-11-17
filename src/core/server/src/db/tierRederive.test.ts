import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { tierFingerprint } from '@spinwatch/hdddb';
import { dataEpoch } from '../timeline/epoch';
import { openMemoryDb } from './index';
import { dismissTierNotice, getTierNotice, rederiveTiers, rederiveTiersIfStale } from './tierRederive';

const log = { info: () => {} };

function seed(): Database {
	const db = openMemoryDb();
	db.prepare('INSERT INTO disks (id, serial, model, label) VALUES (1, ?, ?, ?)').run(
		'SERIAL123',
		'FOOBAR1000',
		'bay 1',
	);
	db.prepare('INSERT INTO disks (id, serial, model) VALUES (2, ?, ?)').run('SERIAL456', 'FOOBAR2000');
	db.prepare("INSERT INTO pool_memberships (disk_id, pool, device, joined_at) VALUES (1, 'tank', 'sda', 0)").run();
	return db;
}

function states(db: Database, diskId: number, rows: [raw: string, tier: string][]): void {
	const insert = db.prepare('INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at) VALUES (?, ?, ?, ?)');
	rows.forEach(([raw, tier], i) => insert.run(diskId, raw, tier, i + 1));
}

function storedUnder(db: Database, fingerprint: string): void {
	db.prepare("INSERT OR REPLACE INTO hdddb_state (key, value) VALUES ('tier_fingerprint', ?)").run(fingerprint);
}

const tiers = (db: Database) =>
	db.prepare('SELECT disk_id, raw_state, tier FROM disk_states ORDER BY disk_id, recorded_at').all();

describe('rederiveTiersIfStale', () => {
	test('does nothing when history was tiered by this drive database', () => {
		const db = seed();
		states(db, 1, [['IDLE', 'sleep']]);
		storedUnder(db, tierFingerprint);
		expect(rederiveTiersIfStale(db, log)).toBeNull();
		expect(tiers(db)).toEqual([{ disk_id: 1, raw_state: 'IDLE', tier: 'sleep' }]);
		expect(db.prepare('SELECT COUNT(*) AS n FROM tier_rederive_runs').get()).toEqual({ n: 0 });
	});

	test('moves only the readings whose tier changed, and records each move', () => {
		const db = seed();
		states(db, 1, [
			['IDLE', 'sleep'],
			['STANDBY_Z', 'sleep'],
			['IDLE', 'sleep'],
			['UNMONITORED', 'unreadable'],
		]);
		states(db, 2, [['ACTIVE or IDLE', 'spinning']]);
		storedUnder(db, 'older');

		const result = rederiveTiersIfStale(db, log, 500)!;
		expect(result).toMatchObject({
			fromFingerprint: 'older',
			toFingerprint: tierFingerprint,
			pairsMoved: 1,
			rowsMoved: 2,
		});
		expect(tiers(db)).toEqual([
			{ disk_id: 1, raw_state: 'IDLE', tier: 'spinning' },
			{ disk_id: 1, raw_state: 'STANDBY_Z', tier: 'sleep' },
			{ disk_id: 1, raw_state: 'IDLE', tier: 'spinning' },
			{ disk_id: 1, raw_state: 'UNMONITORED', tier: 'unreadable' },
			{ disk_id: 2, raw_state: 'ACTIVE or IDLE', tier: 'spinning' },
		]);
		expect(db.prepare('SELECT at, from_fingerprint, to_fingerprint FROM tier_rederive_runs').all()).toEqual([
			{ at: 500, from_fingerprint: 'older', to_fingerprint: tierFingerprint },
		]);
		expect(
			db.prepare('SELECT disk_id, raw_state, old_tier, new_tier, rows_updated FROM tier_rederive_changes').all(),
		).toEqual([{ disk_id: 1, raw_state: 'IDLE', old_tier: 'sleep', new_tier: 'spinning', rows_updated: 2 }]);
		expect(rederiveTiersIfStale(db, log)).toBeNull();
	});

	test('bumps the timeline epoch only when a stored reading moved', () => {
		const db = seed();
		states(db, 1, [['STANDBY_Z', 'sleep']]);
		const epoch = dataEpoch();
		rederiveTiers(db);
		expect(dataEpoch()).toBe(epoch);

		states(db, 2, [['IDLE', 'sleep']]);
		rederiveTiers(db);
		expect(dataEpoch()).not.toBe(epoch);
	});
});

describe('getTierNotice', () => {
	test('a first run corrects history but is not news', () => {
		const db = seed();
		states(db, 1, [['IDLE', 'sleep']]);
		rederiveTiersIfStale(db, log, 500);
		expect(tiers(db)).toEqual([{ disk_id: 1, raw_state: 'IDLE', tier: 'spinning' }]);
		expect(getTierNotice(db)).toEqual({ since: 0, empty: true, disks: [] });
	});

	test('an upgrade that moved nothing is not news', () => {
		const db = seed();
		states(db, 1, [['STANDBY_Z', 'sleep']]);
		storedUnder(db, 'older');
		rederiveTiersIfStale(db, log, 500);
		expect(getTierNotice(db).empty).toBe(true);
	});

	test('lists each disk with what moved, aggregated across upgrades until dismissed', () => {
		const db = seed();
		states(db, 1, [
			['IDLE', 'sleep'],
			['IDLE', 'sleep'],
		]);
		storedUnder(db, 'older');
		rederiveTiersIfStale(db, log, 500);

		states(db, 1, [['IDLE', 'sleep']]);
		states(db, 2, [['STANDBY_Z', 'spinning']]);
		storedUnder(db, 'old');
		rederiveTiersIfStale(db, log, 600);

		expect(getTierNotice(db)).toEqual({
			since: 0,
			empty: false,
			disks: [
				{
					diskId: 1,
					label: 'bay 1',
					device: 'sda',
					model: 'FOOBAR1000',
					changes: [{ rawState: 'IDLE', from: 'sleep', to: 'spinning', readings: 3 }],
				},
				{
					diskId: 2,
					label: null,
					device: null,
					model: 'FOOBAR2000',
					changes: [{ rawState: 'STANDBY_Z', from: 'spinning', to: 'sleep', readings: 1 }],
				},
			],
		});

		dismissTierNotice(db, 600);
		expect(getTierNotice(db)).toEqual({ since: 600, empty: true, disks: [] });

		states(db, 2, [['IDLE', 'sleep']]);
		storedUnder(db, 'old');
		rederiveTiersIfStale(db, log, 700);
		expect(getTierNotice(db).disks.map(d => d.diskId)).toEqual([2]);
	});
});
