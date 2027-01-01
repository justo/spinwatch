import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { managedSpindown, type RemedyActionResult, remedyTag } from '@spinwatch/shared';
import { getConfig, openMemoryDb } from '../db';
import { upsertConfig } from '../db/queries/config';
import { savePlatformCredential } from '../db/queries/platformCredential';
import { ENTRIES_CHANGED_KEY, getRemedyManaged } from '../db/queries/remedyManaged';
import { readRemedyStatuses } from '../db/queries/remedyStatus';
import { log } from '../log';
import type { ProbeRemedyCredential, ProbeRemedyRequest } from '../poller/probe-client';
import { recordRemedyStatuses } from '../poller/loop/remedy-status';
import { remedyRoutes } from '../routes/api/remedies';
import { planFingerprint } from './fingerprint';

const KEY = '7-writekeysecretvalue';

const result = (o: Partial<RemedyActionResult> = {}): RemedyActionResult => ({
	ok: true,
	code: 'ok',
	message: 'applied',
	init_ids: [1],
	cron_ids: [3, 4],
	created: [],
	kept: [],
	deleted: [],
	refused: [],
	runs: [],
	...o,
});

function fakeProbe() {
	const sent: ProbeRemedyRequest[] = [];
	const validated: ProbeRemedyCredential[] = [];
	const probe = {
		next: result(),
		verdict: result({ message: 'connected' }),
		hostId: 'aaa',
		async validatePlatformCredential(_cred: ProbeRemedyCredential) {
			return { ok: true, code: 'ok' as const, message: 'connected', host_id: probe.hostId, version: '25.10.7' };
		},
		async remedyAction(body: ProbeRemedyRequest) {
			sent.push(body);
			return probe.next;
		},
		async validateRemedyCredential(cred: ProbeRemedyCredential) {
			validated.push(cred);
			return probe.verdict;
		},
	};
	return { probe, sent, validated };
}

function setup(o: { platform?: boolean; version?: string } = {}) {
	const db = openMemoryDb();
	if (o.platform !== false) savePlatformCredential(db, { host: 'mynas', username: 'spinwatch', apiKey: '1-readkey' });
	upsertConfig(db, { truenas_version: o.version ?? '25.10.7' });
	const f = fakeProbe();
	const app = remedyRoutes(db, undefined, f.probe);
	const call = (method: string, path: string, body?: unknown, confirm?: string) =>
		app.request(path, {
			method,
			headers: { 'Content-Type': 'application/json', ...(confirm ? { 'X-SpinWatch-Confirm': confirm } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const saveKey = () => call('PUT', '/remedies/write-key', { username: 'swremedy', api_key: KEY }, 'remedy-write-key');
	const fp = planFingerprint(managedSpindown());
	const apply = (fingerprint = fp) =>
		call('POST', '/remedies/truenas-spindown/apply', { fingerprint, confirm: 'apply' }, 'remedy-apply');
	const undo = (confirm = 'remove') => call('POST', '/remedies/truenas-spindown/undo', { confirm }, 'remedy-undo');
	return { db, ...f, call, saveKey, apply, undo, fp };
}

let lines: string[] = [];
beforeEach(() => {
	lines = [];
	log.setSinks([{ write: line => void lines.push(line) }]);
});
afterEach(() => log.setSinks([]));

describe('write key', () => {
	test('validated live before it is stored, and never served', async () => {
		const t = setup();
		t.probe.verdict = result({ ok: false, code: 'missing_role', message: 'the key’s user is not a Full Admin' });
		const refused = await t.saveKey();
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain('not a Full Admin');
		expect(await (await t.call('GET', '/remedies/write-key')).json()).toEqual({ configured: false });

		t.probe.verdict = result();
		const saved = await t.saveKey();
		expect(saved.status).toBe(200);
		expect(t.validated.at(-1)).toMatchObject({ host: 'mynas', username: 'swremedy', api_key: KEY });
		const info = await (await t.call('GET', '/remedies/write-key')).text();
		expect(info).toContain('"configured":true');
		expect(info).not.toContain(KEY);
		expect(await (await t.call('GET', '/remedies')).text()).not.toContain(KEY);
		expect(lines.join('\n')).not.toContain(KEY);
	});

	test('needs the confirm header and a TrueNAS connection', async () => {
		expect((await setup().call('PUT', '/remedies/write-key', { username: 'u', api_key: 'k' })).status).toBe(400);
		expect((await setup().call('PUT', '/remedies/write-key', null, 'remedy-write-key')).status).toBe(400);
		const t = setup({ platform: false });
		expect((await t.saveKey()).status).toBe(400);
		expect(t.validated).toEqual([]);
	});

	test('delete removes it at once, even with Patches off, and leaves no trace', async () => {
		const t = setup();
		await t.saveKey();
		upsertConfig(t.db, { system_changes_enabled: 'false' });
		expect((await t.call('DELETE', '/remedies/write-key')).status).toBe(400);
		const res = await t.call('DELETE', '/remedies/write-key', undefined, 'remedy-write-key');
		expect(await res.json()).toEqual({ configured: false });
		const rows = t.db.query('SELECT * FROM remedy_write_credential').all();
		expect(rows).toEqual([]);
		expect(lines.join('\n')).not.toContain(KEY);
	});
});

describe('apply', () => {
	test('preview shows the exact plan and the fingerprint apply checks', async () => {
		const t = setup();
		const body = (await (await t.call('GET', '/remedies/truenas-spindown/preview')).json()) as unknown;
		expect(body).toEqual({ plan: managedSpindown(), fingerprint: t.fp });
		for (const e of managedSpindown().cron_jobs)
			expect(e.description.startsWith(`${remedyTag('truenas-spindown')} `)).toBe(true);
	});

	test('refused before the probe without the header, the typed confirm, a key, a targeted release, or a current preview', async () => {
		const t = setup();
		expect((await t.call('POST', '/remedies/truenas-spindown/apply', null, 'remedy-apply')).status).toBe(400);
		expect(
			(await t.call('POST', '/remedies/truenas-spindown/apply', { fingerprint: t.fp, confirm: 'apply' })).status,
		).toBe(400);
		expect(
			(await t.call('POST', '/remedies/truenas-spindown/apply', { fingerprint: t.fp }, 'remedy-apply')).status,
		).toBe(400);
		expect(((await (await t.apply()).json()) as RemedyActionResult).code).toBe('unavailable');
		await t.saveKey();
		expect(((await (await t.apply('sha256:stale')).json()) as RemedyActionResult).code).toBe('fingerprint_mismatch');
		upsertConfig(t.db, { truenas_version: '25.04.2.6' });
		expect(((await (await t.apply()).json()) as RemedyActionResult).message).toContain('Not offered');
		upsertConfig(t.db, { truenas_version: '25.10.7', system_changes_enabled: 'false' });
		expect((await t.apply()).status).toBe(409);
		expect(t.sent).toEqual([]);
	});

	test('lends the key for the one request, records what is ours, and asks status to re-read', async () => {
		const t = setup();
		await t.saveKey();
		const res = (await (await t.apply()).json()) as RemedyActionResult;
		expect(res.ok).toBe(true);
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toMatchObject({
			action: 'apply',
			plan: managedSpindown(),
			plan_fingerprint: t.fp,
			credential: { host: 'mynas', username: 'swremedy', api_key: KEY },
			recorded: { init_ids: [], cron_ids: [] },
		});
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toMatchObject({
			initIds: [1],
			cronIds: [3, 4],
			fingerprint: t.fp,
		});
		expect(getConfig(t.db)[ENTRIES_CHANGED_KEY]).toBeDefined();
		const audit = lines.map(l => JSON.parse(l) as Record<string, unknown>).find(l => l.msg === 'remedy action');
		expect(audit).toMatchObject({
			action: 'apply',
			remedy: 'truenas-spindown',
			code: 'ok',
			init_ids: [1],
			cron_ids: [3, 4],
		});
		expect(lines.join('\n')).not.toContain(KEY);
	});

	test('a half-finished apply still records its ids; a busy or refused one records nothing', async () => {
		const t = setup();
		await t.saveKey();
		t.probe.next = result({ ok: false, code: 'busy', init_ids: [], cron_ids: [] });
		await t.apply();
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toBeNull();
		t.probe.next = result({ ok: false, code: 'partial', init_ids: [1], cron_ids: [3] });
		await t.apply();
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toMatchObject({ initIds: [1], cronIds: [3] });
		expect(lines.some(l => l.includes('remedy action failed'))).toBe(true);
	});

	test('a drift refusal or a failed read keeps what was recorded', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		for (const code of ['drift', 'failed'] as const) {
			t.probe.next = result({ ok: false, code, init_ids: [], cron_ids: [] });
			await t.apply();
			expect(getRemedyManaged(t.db, 'truenas-spindown')).toMatchObject({ initIds: [1], cronIds: [3, 4] });
		}
	});

	test('a probe that does not answer records nothing and says so', async () => {
		const t = setup();
		await t.saveKey();
		t.probe.remedyAction = async () => {
			throw new Error('socket closed');
		};
		const res = (await (await t.apply()).json()) as RemedyActionResult;
		expect(res.code).toBe('unreachable');
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toBeNull();
	});
});

describe('undo', () => {
	test('sends the stored plan and ids, and forgets them once none remain', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		upsertConfig(t.db, { system_changes_enabled: 'false' });
		t.probe.next = result({ message: 'undone', init_ids: [], cron_ids: [] });
		const res = (await (await t.undo()).json()) as RemedyActionResult;
		expect(res.ok).toBe(true);
		expect(t.sent.at(-1)).toMatchObject({
			action: 'undo',
			plan_fingerprint: t.fp,
			recorded: { init_ids: [1], cron_ids: [3, 4] },
		});
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toBeNull();
	});

	test('accepts the old confirm word from a tab loaded before the rename, and nothing else', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		t.probe.next = result({ message: 'removed', init_ids: [], cron_ids: [] });
		expect((await t.undo('nope')).status).toBe(400);
		expect((await t.call('POST', '/remedies/truenas-spindown/undo', null, 'remedy-undo')).status).toBe(400);
		expect((await t.undo('undo')).status).toBe(200);
	});

	test('keeps what is left after an incomplete undo', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		t.probe.next = result({ ok: false, code: 'undo_incomplete', init_ids: [], cron_ids: [4] });
		await t.undo();
		expect(getRemedyManaged(t.db, 'truenas-spindown')).toMatchObject({ initIds: [], cronIds: [4] });
	});

	test('needs a key, and refuses with nothing recorded', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		await t.call('DELETE', '/remedies/write-key', undefined, 'remedy-write-key');
		expect(((await (await t.undo()).json()) as RemedyActionResult).code).toBe('unavailable');
		expect(t.sent).toHaveLength(1);
		const fresh = setup();
		await fresh.saveKey();
		expect(((await (await fresh.undo()).json()) as RemedyActionResult).message).toContain('no entries');
	});
});

describe('status with SpinWatch-created entries', () => {
	test('reads applied by SpinWatch, and drifted once one is disabled', async () => {
		const t = setup();
		await t.saveKey();
		await t.apply();
		const plan = managedSpindown();
		const entries = (cronEnabled: boolean) => ({
			drivetempLoaded: false,
			initScripts: [
				{
					id: 1,
					type: 'COMMAND',
					command: 'x',
					when: 'POSTINIT',
					enabled: true,
					timeout: 60,
					comment: plan.init_scripts[0]!.comment,
				},
			],
			cronJobs: [3, 4].map(id => ({
				id,
				command: 'x',
				description: plan.cron_jobs[0]!.description,
				user: 'root',
				enabled: id === 4 ? cronEnabled : true,
				stdoutHidden: true,
				stderrHidden: true,
				schedule: { minute: '0', hour: '*', dom: '*', month: '*', dow: '*' },
			})),
		});
		recordRemedyStatuses(t.db, entries(true), 100, 90);
		expect(readRemedyStatuses(t.db).get('truenas-spindown')?.view.state).toBe('applied_by_spinwatch');
		expect(t.db.query('SELECT kind, source FROM change_markers').all()).toEqual([
			{ kind: 'remedy_entered', source: 'applied' },
		]);
		recordRemedyStatuses(t.db, entries(false), 200, 90);
		expect(readRemedyStatuses(t.db).get('truenas-spindown')?.view.state).toBe('drifted');
	});
});
