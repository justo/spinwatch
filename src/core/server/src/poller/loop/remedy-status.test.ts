import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getConfig, openMemoryDb } from '../../db';
import { upsertConfig } from '../../db/queries/config';
import { readRemedyStatuses, writeRemedyStatus } from '../../db/queries/remedyStatus';
import { log } from '../../log';
import { readTaggedEntries } from '../../remedies/facts';
import { LAPSE_GRACE_SECONDS } from '../../remedies/spindown/status';
import { REMEDY_TAG_PREFIX } from '@spinwatch/shared';
import { ProbeHttpError, type ProbeInfo } from '../probe-client';
import { RemedyStatusSync, TAGGED_EVERY_SECONDS, TAGGED_STALE_SECONDS } from './remedy-status';

const NOW = 1_800_000_000;
const MAX_GAP = 90;
const TAG = 'SpinWatch:truenas-spindown lets HDDs spin down (NAS-137887)';
const MIDCLT = join(import.meta.dir, '../../../../../probe/test/hostsim/testdata/midclt');

const info = (drivetemp_loaded?: boolean) => ({ drivetemp_loaded }) as unknown as ProbeInfo;

// What the probe serves: the captured entries, renamed as tagged.go renames them.
const payload = {
	version: '25.10.7',
	init_scripts: [
		{ id: 1, type: 'COMMAND', command: 'x', script: '', when: 'POSTINIT', enabled: true, timeout: 60, comment: TAG },
	],
	cron_jobs: [
		{
			id: 3,
			command: 'x',
			description: TAG,
			user: 'root',
			enabled: true,
			stdout_hidden: true,
			stderr_hidden: true,
			schedule: { minute: '0', hour: '*', dom: '*', month: '*', dow: '*' },
		},
	],
};

function fakeProbe(answer: () => unknown) {
	const asked: string[] = [];
	return {
		asked,
		probe: {
			taggedEntries: async (prefix: string) => {
				asked.push(prefix);
				return answer();
			},
		},
	};
}

const state = (db: ReturnType<typeof openMemoryDb>) => readRemedyStatuses(db).get('truenas-spindown')?.view.state;

describe('readTaggedEntries', () => {
	test('reads the probe payload, keeping a null list null', () => {
		const t = readTaggedEntries({ ...payload, cron_jobs: null })!;
		expect(t.version).toBe('25.10.7');
		expect(t.initScripts).toEqual([
			{ id: 1, type: 'COMMAND', command: 'x', when: 'POSTINIT', enabled: true, timeout: 60, comment: TAG },
		]);
		expect(t.cronJobs).toBeNull();
	});

	test('drops a malformed entry, not the list', () => {
		const t = readTaggedEntries({ init_scripts: [{ id: 'x' }, payload.init_scripts[0]], cron_jobs: [] })!;
		expect(t.initScripts).toHaveLength(1);
		expect(t.cronJobs).toEqual([]);
		expect(t.version).toBeNull();
	});

	test('a payload that is not an object is untrusted', () => {
		for (const raw of [null, 'x', 3]) expect(readTaggedEntries(raw)).toBeNull();
	});

	test('the captured cron fields the probe passes through keep their meaning', () => {
		const steps = JSON.parse(readFileSync(join(MIDCLT, 'remedy-cronjob-25.10.json'), 'utf8')) as {
			method: string;
			result: { stdout: boolean; stderr: boolean }[];
		}[];
		const query = steps.find(s => s.method === 'cronjob.query' && Array.isArray(s.result) && s.result.length > 0)!;
		// Middleware's stdout/stderr true means hidden; the probe serves them as *_hidden.
		const wire = query.result.map(j => ({
			...j,
			id: 1,
			enabled: true,
			stdout_hidden: j.stdout,
			stderr_hidden: j.stderr,
		}));
		const t = readTaggedEntries({ init_scripts: [], cron_jobs: wire })!;
		expect(t.cronJobs!.every(j => j.stdoutHidden && j.stderrHidden)).toBe(true);
	});
});

describe('RemedyStatusSync', () => {
	test('asks with the one tag prefix, records the verdict and stamps the release', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		await new RemedyStatusSync(db, probe, log).tick(info(false), NOW, false, MAX_GAP);
		expect(asked).toEqual([REMEDY_TAG_PREFIX]);
		expect(state(db)).toBe('applied_by_hand');
		expect(
			(db.prepare("SELECT value FROM config WHERE key = 'truenas_version'").get() as { value: string }).value,
		).toBe('25.10.7');
	});

	test('reads middleware at most every five minutes, but re-judges every tick', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		await sync.tick(info(true), NOW + 30, false, MAX_GAP);
		expect(asked).toHaveLength(1);
		expect(state(db)).toBe('applied_by_hand');
		await sync.tick(info(true), NOW + TAGGED_EVERY_SECONDS, false, MAX_GAP);
		expect(asked).toHaveLength(2);
	});

	test('no /info field is unknown, never unloaded', async () => {
		const db = openMemoryDb();
		await new RemedyStatusSync(db, fakeProbe(() => payload).probe, log).tick(info(undefined), NOW, false, MAX_GAP);
		expect(state(db)).toBe('unknown');
	});

	test('with no credential the entries are not asked and read as unknown', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		await new RemedyStatusSync(db, probe, log).tick(info(true), NOW, true, MAX_GAP);
		expect(asked).toEqual([]);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[1]!.value).toBe('could not be read');
	});

	test('a failed read keeps the last answer until it is stale', async () => {
		const db = openMemoryDb();
		let fail = false;
		const { probe } = fakeProbe(() => {
			if (fail) throw new ProbeHttpError('probe 503', 503, 'tagged entries not readable');
			return payload;
		});
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		fail = true;
		await sync.tick(info(false), NOW + TAGGED_EVERY_SECONDS, false, MAX_GAP);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[2]!.value).toBe('1 in place');
		await sync.tick(info(false), NOW + TAGGED_STALE_SECONDS + 1, false, MAX_GAP);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[2]!.value).toBe('could not be read');
	});

	test('a probe without the route forgets at once', async () => {
		const db = openMemoryDb();
		let missing = false;
		const { probe } = fakeProbe(() => {
			if (missing) throw new ProbeHttpError('probe 404', 404, 'tagged entries unavailable');
			return payload;
		});
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		missing = true;
		await sync.tick(info(false), NOW + TAGGED_EVERY_SECONDS, false, MAX_GAP);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[2]!.value).toBe('could not be read');
	});

	test('the kill switch stops the reads and the recording', async () => {
		const db = openMemoryDb();
		upsertConfig(db, { system_changes_enabled: 'false' });
		const { probe, asked } = fakeProbe(() => payload);
		await new RemedyStatusSync(db, probe, log).tick(info(false), NOW, false, MAX_GAP);
		expect(asked).toEqual([]);
		expect(readRemedyStatuses(db).size).toBe(0);
	});

	test('a lapse is recorded across ticks, dated from when it began', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		const reloadedAt = NOW + 2 * 3600;
		await sync.tick(info(true), reloadedAt, false, MAX_GAP);
		expect(state(db)).toBe('applied_by_hand');
		const lapsedAt = reloadedAt + LAPSE_GRACE_SECONDS + 1;
		for (let at = reloadedAt + 30; at < lapsedAt; at += 30) {
			await sync.tick(info(true), at, false, MAX_GAP);
		}
		await sync.tick(info(true), lapsedAt, false, MAX_GAP);
		await sync.tick(info(true), lapsedAt + 30, false, MAX_GAP);
		const row = readRemedyStatuses(db).get('truenas-spindown')!;
		expect(row.view.state).toBe('lapsed');
		expect(row.stateSince).toBe(lapsedAt);
		expect(row.history).toEqual({ inEffectAt: NOW, completeAt: lapsedAt + 30, loadedSeenAt: reloadedAt });
	});

	test('re-enabling the kill switch asks at once, not after the rest of the interval', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		upsertConfig(db, { system_changes_enabled: 'false' });
		await sync.tick(info(false), NOW + 30, false, MAX_GAP);
		upsertConfig(db, { system_changes_enabled: 'true' });
		await sync.tick(info(false), NOW + 60, false, MAX_GAP);
		expect(asked).toHaveLength(2);
	});

	test('re-enabling the platform asks at once', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		await sync.tick(info(false), NOW + 30, true, MAX_GAP);
		await sync.tick(info(false), NOW + 60, false, MAX_GAP);
		expect(asked).toHaveLength(2);
	});

	test('a restart after a polling gap restarts grace but preserves prior effect and markers', async () => {
		const db = openMemoryDb();
		const { probe } = fakeProbe(() => payload);
		const sync = new RemedyStatusSync(db, probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		await sync.tick(info(true), NOW + 30, false, MAX_GAP);
		const resumedAt = NOW + 2 * 3600;
		await new RemedyStatusSync(db, probe, log).tick(info(true), resumedAt, false, MAX_GAP);
		const row = readRemedyStatuses(db).get('truenas-spindown')!;
		expect(row.view.state).toBe('applied_by_hand');
		expect(row.history.inEffectAt).toBe(NOW);
		expect(row.history.loadedSeenAt).toBe(resumedAt);
		expect(db.query('SELECT kind FROM change_markers').all()).toEqual([{ kind: 'remedy_entered' }]);
	});

	test('continuous observations at a longer configured interval still lapse', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false, 360);
		for (let offset = 300; offset <= LAPSE_GRACE_SECONDS + 600; offset += 300) {
			await sync.tick(info(true), NOW + offset, false, 360);
		}
		expect(state(db)).toBe('lapsed');
		expect(readRemedyStatuses(db).get('truenas-spindown')!.history.loadedSeenAt).toBe(NOW + 300);
	});

	test('an untargeted missing driver without readable entries creates no applied marker', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(
			db,
			fakeProbe(() => ({ version: '25.04.2.6', init_scripts: null, cron_jobs: null })).probe,
			log,
		);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		expect(state(db)).toBe('unknown');
		expect(readRemedyStatuses(db).get('truenas-spindown')!.history.inEffectAt).toBeNull();
		expect(db.query('SELECT kind FROM change_markers').all()).toEqual([]);
	});

	test('a release it does not target leaves an unexplained missing driver unknown', async () => {
		const db = openMemoryDb();
		const empty = { version: '24.10.2', init_scripts: [], cron_jobs: [] };
		await new RemedyStatusSync(db, fakeProbe(() => empty).probe, log).tick(info(false), NOW, false, MAX_GAP);
		expect(state(db)).toBe('unknown');
	});

	test('an answer without a release clears the stored one', async () => {
		const db = openMemoryDb();
		upsertConfig(db, { truenas_version: '25.10.7' });
		await new RemedyStatusSync(db, fakeProbe(() => ({ ...payload, version: null })).probe, log).tick(
			info(false),
			NOW,
			false,
			MAX_GAP,
		);
		expect(getConfig(db).truenas_version).toBeUndefined();
	});
});

describe('change markers for the before/after (#428)', () => {
	const markers = (db: ReturnType<typeof openMemoryDb>) =>
		db.query('SELECT kind, source, scope, label FROM change_markers ORDER BY at').all();

	test('marks the fix coming into effect and being undone, once each', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		await sync.tick(info(false), NOW + 30, false, MAX_GAP);
		expect(markers(db)).toEqual([
			{
				kind: 'remedy_entered',
				source: 'detected',
				scope: 'system',
				label: 'Disable TrueNAS drivetemp polling: in effect',
			},
		]);
		const undone = { ...payload, init_scripts: [], cron_jobs: [] };
		const later = new RemedyStatusSync(db, fakeProbe(() => undone).probe, log);
		await later.tick(info(true), NOW + 600, false, MAX_GAP);
		await later.tick(info(true), NOW + 630, false, MAX_GAP);
		expect(markers(db).map(m => (m as { kind: string }).kind)).toEqual(['remedy_entered', 'remedy_left']);
	});

	test('a lapse and its recovery mark nothing new', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false, MAX_GAP);
		await sync.tick(info(true), NOW + 3600, false, MAX_GAP);
		for (let at = NOW + 3630; at < NOW + 3600 + LAPSE_GRACE_SECONDS + 1; at += 30) {
			await sync.tick(info(true), at, false, MAX_GAP);
		}
		await sync.tick(info(true), NOW + 3600 + LAPSE_GRACE_SECONDS + 1, false, MAX_GAP);
		expect(state(db)).toBe('lapsed');
		await sync.tick(info(false), NOW + 99_000, false, MAX_GAP);
		expect(markers(db)).toHaveLength(1);
	});
});

describe('what the card is told', () => {
	const view = (db: ReturnType<typeof openMemoryDb>) => readRemedyStatuses(db).get('truenas-spindown')!.view;

	test('confirmed only with both tagged entries; unloaded with none is in effect but unattributed', async () => {
		const db = openMemoryDb();
		await new RemedyStatusSync(db, fakeProbe(() => payload).probe, log).tick(info(false), NOW, false, 90);
		expect(view(db)).toMatchObject({ state: 'applied_by_hand', in_effect: true, confirmed: true });

		const other = openMemoryDb();
		upsertConfig(other, { truenas_version: '25.10.7' });
		const none = { ...payload, init_scripts: [], cron_jobs: [] };
		await new RemedyStatusSync(other, fakeProbe(() => none).probe, log).tick(info(false), NOW, false, 90);
		expect(view(other)).toMatchObject({ state: 'applied_by_hand', in_effect: true, confirmed: false });
	});

	test('a reload inside the grace is applied but not in effect', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false, 90);
		await sync.tick(info(true), NOW + 30, false, 90);
		expect(view(db)).toMatchObject({ state: 'applied_by_hand', in_effect: false, confirmed: true });
	});
});

describe('remedy_status', () => {
	test('state_since moves only when the state does', () => {
		const db = openMemoryDb();
		const view = (s: 'lapsed' | 'partial') => ({
			state: s,
			summary: 'x',
			facts: [],
			in_effect: null,
			confirmed: false,
		});
		const h = { inEffectAt: null, completeAt: null, loadedSeenAt: null };
		writeRemedyStatus(db, 'truenas-spindown', view('partial'), h, 100);
		writeRemedyStatus(db, 'truenas-spindown', view('partial'), h, 200);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.stateSince).toBe(100);
		writeRemedyStatus(db, 'truenas-spindown', view('lapsed'), h, 300);
		const row = readRemedyStatuses(db).get('truenas-spindown')!;
		expect([row.stateSince, row.checkedAt]).toEqual([300, 300]);
	});

	test('a state this build does not know reads as never checked', () => {
		const db = openMemoryDb();
		db.prepare(
			"INSERT INTO remedy_status VALUES ('truenas-spindown', 'retired_state', 's', '[]', 1, NULL, NULL, NULL, NULL, 0, 1)",
		).run();
		expect(readRemedyStatuses(db).size).toBe(0);
	});

	test('unparseable stored facts read as none', () => {
		const db = openMemoryDb();
		db.prepare(
			"INSERT INTO remedy_status VALUES ('truenas-spindown', 'partial', 's', 'not json', 1, NULL, NULL, NULL, NULL, 0, 1)",
		).run();
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts).toEqual([]);
	});
});
