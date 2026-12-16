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
		async validatePlatformCredential(): Promise<ProbePlatformVerdict> {
			return { ok: true, code: 'ok', message: 'connected', host_id: probe.hostId, version: probe.version };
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
	test('upgrading never binds an old key to the current connection address', async () => {
		const db = new Database(':memory:');
		try {
			runMigrations(
				db,
				migrations.filter(m => m.id <= 21),
			);
			const t = setup(db);
			db.query(
				"INSERT INTO remedy_write_credential (id, username, api_key, updated_at, host_id) VALUES (1, 'writer', 'demo-write-key', 100, 'aaa')",
			).run();
			const r = REMEDIES[0]!;
			const preview = previewManaged(r)!;
			recordRemedyManaged(
				db,
				r.id,
				{
					hostId: 'aaa',
					initIds: [1],
					cronIds: [3, 4],
					plan: preview.plan,
					fingerprint: preview.fingerprint,
				},
				100,
			);
			t.connect('attacker.example');
			runMigrations(db);
			expect(getRemedyWriteKeyInfo(db)).toMatchObject({ configured: true, paused_for: '' });
			expect((await t.undo()).ok).toBe(false);
			expect((await t.apply()).ok).toBe(false);
			expect(t.sent).toHaveLength(0);
			t.connect('mynas');
			expect((await t.undo()).ok).toBe(false);
			expect(t.sent).toHaveLength(0);
			await t.save();
			expect((await t.undo()).ok).toBe(true);
			expect(t.sent.at(-1)).toMatchObject({
				credential: { host: 'mynas' },
				recorded: { init_ids: [1], cron_ids: [3, 4] },
			});
		} finally {
			db.close();
		}
	});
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
	// #489: system.host_id is whatever the named host answers, so a hostile one
	// answers ours. The key goes only to the address it was entered for.
	test('a new address claiming the same identity receives no write key', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('attacker.example');
		expect(getRemedyWriteKeyInfo(t.db)).toMatchObject({ configured: true, paused_for: 'mynas' });
		expect((await t.undo()).message).toContain('paused');
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]?.credential.host).toBe('mynas');
	});
	test('switching back to the original address resumes the write key', async () => {
		const t = setup();
		await t.save();
		await t.apply();
		t.connect('attacker.example');
		t.connect('mynas');
		expect(getRemedyWriteKeyInfo(t.db)).toEqual({ configured: true, username: 'writer', updated_at: 100 });
		expect((await t.undo()).ok).toBe(true);
		expect(t.sent.every(req => req.credential.host === 'mynas')).toBe(true);
	});
	test('a key stored with no address is lent to nothing', async () => {
		const t = setup();
		await t.save();
		t.db.query('UPDATE remedy_write_credential SET address = NULL').run();
		expect(getRemedyWriteKeyInfo(t.db)).toMatchObject({ paused_for: '' });
		expect((await t.apply()).code).toBe('unavailable');
		expect(t.sent).toHaveLength(0);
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
	test('the write key is never sent over an unencrypted address', async () => {
		for (const host of ['ws://mynas', 'http://mynas', ' WS://mynas']) {
			const t = setup();
			t.connect(host);
			expect((await t.save()).message).toContain('only sent over TLS');
			expect(t.validated()).toBe(0);
			expect(getRemedyWriteKey(t.db)).toBeNull();
		}
	});
	test('a connection pinned to PLAIN does not pin the write key to it', async () => {
		const t = setup();
		savePlatformCredential(t.db, { host: 'mynas', username: 'reader', apiKey: 'demo-read-key', mechanism: 'plain' });
		await t.save();
		await t.apply();
		expect(t.sent.at(-1)?.credential.auth_mechanism).toBe('auto');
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
