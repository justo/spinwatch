import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openMemoryDb } from '../../db';
import { upsertConfig } from '../../db/queries/config';
import { readRemedyStatuses, writeRemedyStatus } from '../../db/queries/remedyStatus';
import { log } from '../../log';
import { readTaggedEntries } from '../../remedies/facts';
import { REMEDY_TAG_PREFIX } from '../../remedies/tag';
import { ProbeHttpError, type ProbeInfo } from '../probe-client';
import { RemedyStatusSync, TAGGED_EVERY_SECONDS, TAGGED_STALE_SECONDS } from './remedy-status';

const NOW = 1_800_000_000;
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
		await new RemedyStatusSync(db, probe, log).tick(info(false), NOW, false);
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
		await sync.tick(info(false), NOW, false);
		await sync.tick(info(true), NOW + 30, false);
		expect(asked).toHaveLength(1);
		expect(state(db)).toBe('applied_by_hand');
		await sync.tick(info(true), NOW + TAGGED_EVERY_SECONDS, false);
		expect(asked).toHaveLength(2);
	});

	test('no /info field is unknown, never unloaded', async () => {
		const db = openMemoryDb();
		await new RemedyStatusSync(db, fakeProbe(() => payload).probe, log).tick(info(undefined), NOW, false);
		expect(state(db)).toBe('unknown');
	});

	test('with no credential the entries are not asked and read as unknown', async () => {
		const db = openMemoryDb();
		const { probe, asked } = fakeProbe(() => payload);
		await new RemedyStatusSync(db, probe, log).tick(info(true), NOW, true);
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
		await sync.tick(info(false), NOW, false);
		fail = true;
		await sync.tick(info(false), NOW + TAGGED_EVERY_SECONDS, false);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[2]!.value).toBe('1 in place');
		await sync.tick(info(false), NOW + TAGGED_STALE_SECONDS + 1, false);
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
		await sync.tick(info(false), NOW, false);
		missing = true;
		await sync.tick(info(false), NOW + TAGGED_EVERY_SECONDS, false);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts[2]!.value).toBe('could not be read');
	});

	test('the kill switch stops the reads and the recording', async () => {
		const db = openMemoryDb();
		upsertConfig(db, { system_changes_enabled: 'false' });
		const { probe, asked } = fakeProbe(() => payload);
		await new RemedyStatusSync(db, probe, log).tick(info(false), NOW, false);
		expect(asked).toEqual([]);
		expect(readRemedyStatuses(db).size).toBe(0);
	});

	test('a lapse is recorded across ticks, dated from when it began', async () => {
		const db = openMemoryDb();
		const sync = new RemedyStatusSync(db, fakeProbe(() => payload).probe, log);
		await sync.tick(info(false), NOW, false);
		const lapsedAt = NOW + 2 * 3600;
		await sync.tick(info(true), lapsedAt, false);
		await sync.tick(info(true), lapsedAt + 600, false);
		const row = readRemedyStatuses(db).get('truenas-spindown')!;
		expect(row.view.state).toBe('lapsed');
		expect(row.stateSince).toBe(lapsedAt);
		expect(row.history.inEffectAt).toBe(NOW);
	});
});

describe('remedy_status', () => {
	test('state_since moves only when the state does', () => {
		const db = openMemoryDb();
		const view = (s: 'lapsed' | 'partial') => ({ state: s, summary: 'x', facts: [] });
		const h = { inEffectAt: null, completeAt: null };
		writeRemedyStatus(db, 'truenas-spindown', view('partial'), h, 100);
		writeRemedyStatus(db, 'truenas-spindown', view('partial'), h, 200);
		expect(readRemedyStatuses(db).get('truenas-spindown')!.stateSince).toBe(100);
		writeRemedyStatus(db, 'truenas-spindown', view('lapsed'), h, 300);
		const row = readRemedyStatuses(db).get('truenas-spindown')!;
		expect([row.stateSince, row.checkedAt]).toEqual([300, 300]);
	});

	test('unparseable stored facts read as none', () => {
		const db = openMemoryDb();
		db.prepare(
			"INSERT INTO remedy_status VALUES ('truenas-spindown', 'partial', 's', 'not json', 1, NULL, NULL, 1)",
		).run();
		expect(readRemedyStatuses(db).get('truenas-spindown')!.view.facts).toEqual([]);
	});
});
