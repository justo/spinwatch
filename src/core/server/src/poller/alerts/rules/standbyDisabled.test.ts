import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../../db';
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
			'HDD Standby is Always On in TrueNAS, so /dev/sda will not spin down however quiet its pool gets. Set a standby time on the drive to let it sleep. Its pool-mates are set to 30 min.',
		);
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
