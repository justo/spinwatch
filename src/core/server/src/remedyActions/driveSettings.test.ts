import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DriveSettingsChange, DriveSettingsList, DriveSettingsResult } from '@spinwatch/shared';
import { openMemoryDb, registerDisk } from '../db';
import { upsertConfig } from '../db/queries/config';
import { savePlatformCredential } from '../db/queries/platformCredential';
import { saveRemedyWriteKey } from '../db/queries/remedyWriteKey';
import { log } from '../log';
import { type ProbeDiskSettings, ProbeHttpError, type ProbeRemedyCredential } from '../poller/probe-client';
import { driveSettingsRoutes } from '../routes/api/driveSettings';

const KEY = '7-writekeysecretvalue';
const row = (name: string, serial: string): ProbeDiskSettings => ({
	name,
	identifier: `{serial}${serial}`,
	serial,
	model: 'EXAMPLE-1',
	size: 4_000_000_000_000,
	description: '',
	transfer_mode: 'Auto',
	rotation_rate: 7200,
	hdd_standby: '30',
	adv_power_mgmt: '127',
});
const change = (serial = 'SERIAL1'): DriveSettingsChange => ({
	identifier: `{serial}${serial}`,
	expected: { adv_power_mgmt: '127' },
	set: { adv_power_mgmt: '64' },
});

function setup(o: { admin?: boolean; key?: boolean } = {}) {
	const db = openMemoryDb();
	savePlatformCredential(db, { host: 'mynas', username: 'spinwatch', apiKey: '1-readkey' });
	registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL1' });
	registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'SERIAL2' });
	if (o.key !== false) saveRemedyWriteKey(db, { username: 'writer', apiKey: KEY, hostId: 'aaa' }, 1);
	const sent: { credential: ProbeRemedyCredential; changes: DriveSettingsChange[] }[] = [];
	const probe = {
		rows: [row('sda', 'SERIAL1'), row('sdb', 'SERIAL2'), row('nvme0n1', 'SERIAL3')],
		error: null as Error | null,
		hostId: 'aaa',
		async diskSettings() {
			if (probe.error) throw probe.error;
			return probe.rows;
		},
		async validatePlatformCredential() {
			return {
				ok: true,
				code: 'ok' as const,
				message: '',
				host_id: probe.hostId,
				privilege: { roles: [], full_admin: o.admin === true },
			};
		},
		async updateDiskSettings(credential: ProbeRemedyCredential, changes: DriveSettingsChange[]) {
			sent.push({ credential, changes });
			const disks = changes.map(c => ({ identifier: c.identifier, code: 'ok', message: 'saved' }));
			return { ok: true, code: 'ok', message: 'saved', disks };
		},
	};
	const app = driveSettingsRoutes(db, probe);
	const get = async () => (await (await app.request('/drive-settings')).json()) as DriveSettingsList;
	const post = async (changes: unknown, confirm = 'drive-settings') => {
		const res = await app.request('/drive-settings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-SpinWatch-Confirm': confirm },
			body: JSON.stringify({ changes }),
		});
		return { status: res.status, body: (await res.json()) as DriveSettingsResult };
	};
	return { db, app, probe, sent, get, post };
}

let lines: string[] = [];
beforeEach(() => {
	lines = [];
	log.setSinks([{ write: line => void lines.push(line) }]);
});
afterEach(() => log.setSinks([]));

describe('reading', () => {
	test('lists monitored drives only, and leaves out one whose serial has moved', async () => {
		const t = setup();
		expect((await t.get()).drives.map(d => [d.name, d.pool])).toEqual([
			['sda', 'tank'],
			['sdb', 'tank'],
		]);
		t.probe.rows[1] = row('sdb', 'REPLACED');
		expect((await t.get()).drives.map(d => d.name)).toEqual(['sda']);
	});

	test('says why it cannot be edited', async () => {
		expect((await setup().get()).locked).toBeNull();
		expect((await setup({ key: false }).get()).locked?.path).toBe('/changes');
		const t = setup({ key: false });
		upsertConfig(t.db, { system_changes_enabled: 'false' });
		expect((await t.get()).locked?.path).toBe('/settings');
	});

	test('an older probe and an unreachable TrueNAS read differently', async () => {
		const t = setup();
		t.probe.error = new ProbeHttpError('/platform/disks', 404, 'not found');
		const old = await t.app.request('/drive-settings');
		expect(old.status).toBe(503);
		expect(await old.text()).toContain('Update the probe');
		t.probe.error = new Error('down');
		expect(await (await t.app.request('/drive-settings')).text()).toContain('Could not read');
	});
});

describe('saving', () => {
	test('lends the write key, and logs neither it nor a serial', async () => {
		const t = setup();
		expect((await t.post([change()])).body.ok).toBe(true);
		expect(t.sent[0]).toMatchObject({ credential: { username: 'writer', api_key: KEY }, changes: [change()] });
		const out = lines.join('\n');
		expect(out).toContain('drive settings saved');
		expect(out).not.toContain(KEY);
		expect(out).not.toContain('SERIAL1');
	});

	test('an admin connection key writes itself', async () => {
		const t = setup({ admin: true });
		await t.post([change()]);
		expect(t.sent[0]!.credential.api_key).toBe('1-readkey');
	});

	test('a stored key is enough, with System Patches hidden', async () => {
		const t = setup();
		upsertConfig(t.db, { system_changes_enabled: 'false' });
		expect((await t.get()).locked).toBeNull();
		expect((await t.post([change()])).body.ok).toBe(true);
		expect(t.sent).toHaveLength(1);
	});

	test('nothing is sent when it is refused', async () => {
		const t = setup();
		expect((await t.post([change()], 'other')).status).toBe(400);
		for (const bad of [[], 'x', [{ ...change(), set: { passwd: 'x' } }], [{ ...change(), set: { hdd_standby: 30 } }]]) {
			expect((await t.post(bad)).status).toBe(400);
		}
		expect((await t.post([change('SERIAL3')])).body.code).toBe('invalid');
		t.probe.hostId = 'bbb';
		expect((await t.post([change()])).body.message).toContain('different NAS');
		expect((await setup({ key: false }).post([change()])).body.code).toBe('unavailable');
		expect(t.sent).toEqual([]);
	});
});
