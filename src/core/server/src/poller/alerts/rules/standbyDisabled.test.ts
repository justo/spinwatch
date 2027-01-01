import { describe, test, expect } from 'bun:test';
import { insertState, openMemoryDb, registerDisk } from '../../../db';
import { recordPowerPoll } from '../../../db/queries/powerPolls';
import type { AlertContext } from '../types';
import { standbyDisabledRule } from './standbyDisabled';

const NOW = Math.floor(Date.now() / 1000);

type Db = ReturnType<typeof openMemoryDb>;

const ctx = (db: Db): AlertContext => ({ db, config: {}, now: NOW });

function disk(db: Db, device: string, pool: string, hdd_standby: string | null): number {
	return registerDisk(db, { device, pool, serial: device, hdd_standby });
}

describe('standbyDisabledRule', () => {
	test('names an Always On member at registration, with its pool-mates’ setting as the target', () => {
		const db = openMemoryDb();
		const sda = disk(db, '/dev/sda', 'tank', 'ALWAYS ON');
		disk(db, '/dev/sdb', 'tank', '30');
		disk(db, '/dev/sdc', 'tank', '30');

		const drafts = standbyDisabledRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({ key: `disk:${sda}`, diskId: sda, pool: 'tank', surface: 'inline' });
		expect(drafts[0]!.title).toBe('Set never to spin down');
		expect(drafts[0]!.detail).toBe(
			'/dev/sda has HDD Standby set to Always On. Set a standby time to let it sleep. The other pool members are set to 30 min.',
		);
	});

	test('an absent Always On member does not change the alert for a present one', () => {
		const db = openMemoryDb();
		const first = disk(db, '/dev/sda', 'tank', 'ALWAYS ON');
		const second = disk(db, '/dev/sdb', 'tank', 'ALWAYS ON');
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?').run(NOW - 3600, first);
		const active = { ...ctx(db), config: { probe_last_contact: String(NOW) } };
		expect(standbyDisabledRule.evaluate(active).map(d => d.diskId)).toEqual([second]);
	});

	test('a probe outage does not bring a pulled drive back into standby alerts', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'OLD', hdd_standby: 'ALWAYS ON' }, NOW - 3600);
		const present = disk(db, '/dev/sdb', 'tank', 'ALWAYS ON');
		recordPowerPoll(db, NOW, 90);
		const config = { probe_last_contact: String(NOW) };
		for (const now of [NOW, NOW + 3600]) {
			expect(standbyDisabledRule.evaluate({ db, config, now }).map(d => d.diskId)).toEqual([present]);
		}
	});

	test('a whole pool set to Always On is one alert', () => {
		const db = openMemoryDb();
		disk(db, '/dev/sda', 'tank', 'ALWAYS ON');
		disk(db, '/dev/sdb', 'tank', 'ALWAYS ON');

		const drafts = standbyDisabledRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual(['pool:tank']);
		expect(drafts[0]!.surface).toBeUndefined();
	});

	test('silent for a set standby time and for an unknown one', () => {
		const db = openMemoryDb();
		disk(db, '/dev/sda', 'tank', '30');
		disk(db, '/dev/sdb', 'tank', null);
		expect(standbyDisabledRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a pool-less allowlist drive is named on its own', () => {
		const db = openMemoryDb();
		const sdx = registerDisk(db, { device: '/dev/sdx', serial: 'SERIAL9', hdd_standby: 'ALWAYS ON' });
		const drafts = standbyDisabledRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${sdx}`]);
		expect(drafts[0]!.detail).not.toContain('pool-mates');
	});
});

describe('standbyDisabledRule — unsupported drives (#356)', () => {
	function sas(db: Db, device: string, pool: string, hdd_standby: string | null): number {
		const id = disk(db, device, pool, hdd_standby);
		insertState(db, device, 'UNSUPPORTED', 'unsupported', NOW - 60);
		return id;
	}

	test('an unsupported drive set to Always On raises nothing', () => {
		const db = openMemoryDb();
		sas(db, '/dev/sdc', 'tank', 'ALWAYS ON');
		disk(db, '/dev/sda', 'tank', '30');
		expect(standbyDisabledRule.evaluate(ctx(db))).toEqual([]);
	});

	test('it still counts as a member, so the ATA drives are named one by one, not as the whole pool', () => {
		const db = openMemoryDb();
		const sda = disk(db, '/dev/sda', 'tank', 'ALWAYS ON');
		const sdb = disk(db, '/dev/sdb', 'tank', 'ALWAYS ON');
		sas(db, '/dev/sdc', 'tank', '20');

		const drafts = standbyDisabledRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${sda}`, `disk:${sdb}`]);
		expect(drafts[0]!.detail).not.toContain('20 min');
	});
});
