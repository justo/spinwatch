import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { openMemoryDb } from '../db';
import { migrations, runMigrations } from '../db/migrations';
import { upsertConfig } from '../db/queries/config';
import { deletePlatformCredential, savePlatformCredential } from '../db/queries/platformCredential';
import { getRemedyManaged, recordRemedyManaged } from '../db/queries/remedyManaged';
import { getRemedyWriteKey, getRemedyWriteKeyInfo } from '../db/queries/remedyWriteKey';
import { REMEDIES } from '../remedies/registry';
import type { ProbePlatformVerdict, ProbeRemedyRequest } from '../poller/probe-client';
import { applyManaged, undoManaged, previewManaged, saveValidatedWriteKey, refused } from './actions';

function setup(db = openMemoryDb()) {
	const connect = (host: string) => savePlatformCredential(db, { host, username: 'reader', apiKey: 'demo-read-key' });
	connect('mynas');
	upsertConfig(db, { truenas_version: '25.10.7' });
	const sent: ProbeRemedyRequest[] = [];
	let validated = 0;
	const probe = {
		hostId: 'aaa',
		version: '25.10.7' as string | undefined,
		fullAdmin: false,
		async validatePlatformCredential(): Promise<ProbePlatformVerdict> {
			return {
				ok: true,
				code: 'ok',
				message: 'connected',
				host_id: probe.hostId,
				version: probe.version,
				privilege: { roles: [], full_admin: probe.fullAdmin },
			};
		},
		async validateRemedyCredential() {
			validated++;
			return { ...refused('ok', 'connected'), ok: true };
		},
		async remedyAction(req: ProbeRemedyRequest) {
			sent.push(req);
			return {
				...refused('ok', 'done'),
				ok: true,
				init_ids: req.action === 'apply' ? [1] : [],
				cron_ids: req.action === 'apply' ? [3, 4] : [],
			};
		},
	};
	const r = REMEDIES[0]!;
	return {
		db,
		probe,
		sent,
		connect,
		validated: () => validated,
		save: () => saveValidatedWriteKey(db, probe, { username: 'writer', apiKey: 'demo-write-key' }, 100),
		apply: () => applyManaged(db, probe, r, previewManaged(r)!.fingerprint, 100),
		undo: () => undoManaged(db, probe, r, 200),
	};
}

describe('managed actions are bound to the NAS identity', () => {
	test('a previous NAS release cannot authorize writes to an untargeted destination', async () => {
		const t = setup();
		await t.save();
		t.connect('othernas');
		t.probe.hostId = 'bbb';
		t.probe.version = '25.04.2.6';
		await t.save();
		expect((await t.apply()).message).toContain('Not offered on TrueNAS 25.04.2.6');
		expect(t.sent).toHaveLength(0);
	});

	test('the live release is checked, not the one cached when the key was saved', async () => {
		const t = setup();
		await t.save();
		t.probe.version = '25.04.2.6';
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});

	test('an unreadable live release blocks apply but never strands undo', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		for (const version of [undefined, '', 'nightly']) {
			t.probe.version = version;
			expect((await t.apply()).code).toBe('unavailable');
		}
		expect(t.sent).toHaveLength(1);
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.at(-1)?.action).toBe('undo');
	});

	test('a different NAS receives neither the old write key nor its recorded IDs', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('othernas');
		t.probe.hostId = 'bbb';
		expect((await t.apply()).code).toBe('unavailable');
		expect((await t.undo()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(1);
		expect(getRemedyManaged(t.db, 'truenas-spindown', 'aaa')?.cronIds).toEqual([3, 4]);
		await t.save();
		await t.apply();
		expect(t.sent.at(-1)?.recorded).toEqual({ init_ids: [], cron_ids: [] });
		expect(getRemedyManaged(t.db, 'truenas-spindown', 'aaa')?.cronIds).toEqual([3, 4]);
		expect(getRemedyManaged(t.db, 'truenas-spindown', 'bbb')?.cronIds).toEqual([3, 4]);
		await t.undo();
		expect(getRemedyManaged(t.db, 'truenas-spindown', 'aaa')?.cronIds).toEqual([3, 4]);
		expect(getRemedyManaged(t.db, 'truenas-spindown', 'bbb')).toBeNull();
	});
	test('the same NAS at a new address retains its undo records', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('nas-alias');
		await t.save();
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.at(-1)).toMatchObject({
			action: 'undo',
			credential: { host: 'nas-alias' },
			recorded: { init_ids: [1], cron_ids: [3, 4] },
		});
	});
	test('a reapply at a new address sends the IDs recorded for the same NAS', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('nas-alias');
		await t.save();
		expect((await t.apply()).ok).toBe(true);
		expect(t.sent.at(-1)).toMatchObject({
			action: 'apply',
			credential: { host: 'nas-alias' },
			recorded: { init_ids: [1], cron_ids: [3, 4] },
		});
	});
	// The probe dials only this NAS's own addresses (#489), so another address of it keeps the key.
	test('another address for the same NAS keeps the write key', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('nas-alias');
		expect(getRemedyWriteKeyInfo(t.db)).toEqual({ configured: true, username: 'writer', updated_at: 100 });
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.at(-1)).toMatchObject({ credential: { host: 'nas-alias', username: 'writer' } });
	});
	test('saving the same address again keeps the write key', async () => {
		const t = setup();
		await t.save();
		t.connect('mynas');
		expect(getRemedyWriteKey(t.db)?.apiKey).toBe('demo-write-key');
		expect((await t.apply()).ok).toBe(true);
	});
	test('forgetting the TrueNAS connection forgets the write key', async () => {
		const t = setup();
		await t.save();
		deletePlatformCredential(t.db);
		expect(getRemedyWriteKey(t.db)).toBeNull();
	});
	test('a different identity at the same address is refused too', async () => {
		const t = setup();
		await t.save();
		t.probe.hostId = 'bbb';
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});
	test('an unknown identity blocks saving and sending the write key', async () => {
		const t = setup();
		t.probe.hostId = '';
		expect((await t.save()).ok).toBe(false);
		expect(t.validated()).toBe(0);
		expect(getRemedyWriteKey(t.db)).toBeNull();
		t.probe.hostId = 'aaa';
		await t.save();
		t.probe.hostId = '';
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});
	test('a connection change during identity validation sends no write key', async () => {
		const t = setup();
		await t.save();
		t.probe.validatePlatformCredential = async () => {
			t.connect('othernas');
			return { ok: true, code: 'ok', message: 'connected', host_id: 'aaa' };
		};
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});
	test('forgetting and replacing an admin connection during validation cannot lend the forgotten key', async () => {
		const t = setup();
		t.probe.fullAdmin = true;
		const validate = t.probe.validatePlatformCredential;
		t.probe.validatePlatformCredential = async () => {
			deletePlatformCredential(t.db);
			savePlatformCredential(t.db, { host: 'mynas', username: 'reader', apiKey: 'replacement-key' });
			return validate();
		};
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});
	test('a connection change during candidate validation saves no binding', async () => {
		const t = setup();
		t.probe.validateRemedyCredential = async () => {
			t.connect('othernas');
			return { ...refused('ok', 'connected'), ok: true };
		};
		expect((await t.save()).ok).toBe(false);
		expect(getRemedyWriteKey(t.db)).toBeNull();
	});
	test('legacy unbound keys require entering the key again', async () => {
		const t = setup();
		await t.save();
		t.db.query('UPDATE remedy_write_credential SET host_id = NULL').run();
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
	});
});

describe('an admin connection key writes itself', () => {
	test('applies and removes with no write key, lending the connection key', async () => {
		const t = setup();
		t.probe.fullAdmin = true;
		expect((await t.apply()).ok).toBe(true);
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.map(req => req.credential)).toEqual([
			expect.objectContaining({ host: 'mynas', username: 'reader', api_key: 'demo-read-key' }),
			expect.objectContaining({ host: 'mynas', username: 'reader', api_key: 'demo-read-key' }),
		]);
	});
	test('prefers the connection key over a stored write key', async () => {
		const t = setup();
		await t.save();
		t.probe.fullAdmin = true;
		await t.apply();
		expect(t.sent.at(-1)?.credential.username).toBe('reader');
	});
	test('a read-only connection key with no write key sends nothing', async () => {
		const t = setup();
		expect((await t.apply()).message).toContain('Full Admin');
		expect(t.sent).toHaveLength(0);
	});
	test('a connection key that lost Full Admin falls back to the write key', async () => {
		const t = setup();
		t.probe.fullAdmin = true;
		await t.apply();
		t.probe.fullAdmin = false;
		await t.save();
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.at(-1)?.credential.username).toBe('writer');
	});
});
