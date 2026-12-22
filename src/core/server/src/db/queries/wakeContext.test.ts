import { expect, test } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, finishWakeAttribution, type WakeAttribution } from '..';
import { buildJournalAttributions } from '../../poller/attribution/causes/journal';
import { buildZfsAttributions } from '../../poller/attribution/causes/zfs';
import { buildSnapshotAttributions } from '../../poller/attribution/causes/snapshot';
import type { JournalEntry } from '../../poller/probe-client';
import { queryActivity } from '../../timeline/activity';
import { getWakeEvent, listWakeEventsPage } from './events';
import { getCauses } from './stats';
import { reconcileScheduledTasks } from './scheduledTasks';

const at = 1792379524;
const date = new Date(at * 1000);
const iso = (s: number) => new Date((at + s) * 1000).toISOString();
const range = { pool: 'tank', from: at - 90, to: at + 10 };
const flush: WakeAttribution = {
	source: 'txg',
	process_name: 'ZFS txg sync',
	pool: 'tank',
	first_event_at: at - 1,
	last_event_at: at - 1,
	read_count: 0,
	write_count: 1,
	confidence: 'high',
	is_primary: true,
	detail: 'txg 14',
};
const scrub = (s = -3, pool = 'tank') => buildZfsAttributions([{ pool, kind: 'scrub', at: iso(s) }], date, 'tank');
function replay(attrs: WakeAttribution[], status: 'unresolved' | 'unavailable' | 'confirmed' = 'unresolved') {
	const db = openMemoryDb();
	registerDisk(db, { device: '/dev/sda', serial: 'W1', pool: 'tank' });
	const { wakeEventId } = insertWake(db, {
		device: '/dev/sda',
		pool: 'tank',
		woken_at: at,
		attributionStatus: status,
		attributions: attrs,
	});
	const event = () => {
		const page = listWakeEventsPage(db, { pool: 'tank' }).events;
		expect(page).toHaveLength(1);
		expect(page[0]).toEqual(getWakeEvent(db, wakeEventId));
		return page[0] as { possible_cause?: unknown };
	};
	return { db, wakeEventId, event, timeline: () => queryActivity(db, range) };
}

test('SMART cron fixture gives the same possible explanation on both surfaces, with no new primary', async () => {
	const entries: JournalEntry[] = await Bun.file(
		import.meta.dir + '/../../../../../probe/test/hostsim/testdata/journalctl/smart-test-cron.entries.json',
	).json();
	const attrs = buildJournalAttributions(entries, date, 'tank', ['/dev/sda']);
	const { db, event, timeline } = replay(attrs);
	expect(event()).toMatchObject({
		attribution_status: 'unresolved',
		waker_process: null,
		possible_cause: {
			source: 'journal',
			name: 'SMART test',
			confidence: 'medium',
			detail: expect.stringContaining('Journal 3s before wake'),
		},
	});
	expect(timeline()).toMatchObject([{ type: 'wake', possible_cause: event().possible_cause }]);
	expect(getCauses(db, range.from, range.to).rows).toHaveLength(0);
	const read = replay(
		[{ ...flush, source: 'disk_read', process_name: 'reader', read_count: 1, write_count: 0 }, ...attrs, ...scrub()],
		'confirmed',
	);
	expect(read.event().possible_cause).toBeUndefined();
	expect(read.timeline()).toMatchObject([{ process_name: 'reader' }]);
});

test('SMART requires an accepted, in-scope test at or before the wake', () => {
	const entry = {
		unit: 'middlewared.service',
		comm: 'sudo',
		pid: 3,
		at: iso(-1),
		message:
			'@cee:' +
			JSON.stringify({ sudo: { accept: { runargv: ['midclt', 'call', 'disk.smart_test', 'SHORT', '["sdb"]'] } } }),
	};
	const check = (e: JournalEntry, target = '/dev/sda') =>
		replay(buildJournalAttributions([e], date, 'tank', [target])).event().possible_cause;
	expect(check(entry)).toBeUndefined();
	expect(check(entry, '/dev/sdb')).toBeDefined();
	expect(check({ ...entry, at: iso(0.1) }, 'sdb')).toBeUndefined();
	expect(check({ ...entry, comm: 'middlewared', message: 'error running disk.smart_test SHORT' })).toBeUndefined();
});

test('a specific scrub accompanies a flush until late writer evidence replaces it', () => {
	const { db, wakeEventId, event, timeline } = replay([flush, ...scrub(), ...scrub(-5)], 'confirmed');
	expect(event()).toMatchObject({
		attribution_source: 'txg',
		possible_cause: { name: 'ZFS scrub', confidence: 'medium' },
	});
	expect(timeline()).toMatchObject([{ source: 'txg', detail: 'txg 14', possible_cause: event().possible_cause }]);
	expect(
		finishWakeAttribution(
			db,
			wakeEventId,
			at,
			'confirmed',
			[
				{ ...flush, source: 'txg_writer', process_name: 'writer' },
				{ ...flush, is_primary: false, relation: 'flush' },
			],
			'confirmed',
		),
	).toBe(true);
	expect(event().possible_cause).toBeUndefined();
	expect(timeline()).toMatchObject([{ source: 'txg_writer' }]);
});

test('stale, subsequent, unrelated and unavailable samples do not explain wakes', () => {
	for (const rows of [scrub(-31), scrub(0.1), scrub(1), scrub(-1, 'other')]) {
		const { event, timeline } = replay(rows);
		expect(event().possible_cause).toBeUndefined();
		expect(timeline()).toHaveLength(0);
	}
	expect(replay(scrub(), 'unavailable').event().possible_cause).toBeUndefined();
});

test('snapshot matches a task on its own dataset, a schedule alone is weaker', () => {
	const snapshot = buildSnapshotAttributions(
		[{ pool: 'tank', op: 'create', dataset: 'tank/data', names: ['auto'], count: 1, start: iso(-2), end: iso(-2) }],
		date,
		'tank',
	);
	const task = (db: ReturnType<typeof openMemoryDb>, dataset: string) =>
		reconcileScheduledTasks(
			db,
			{
				timezone: 'UTC',
				covered: ['snapshot'],
				tasks: [
					{
						taskId: 22,
						kind: 'snapshot',
						datasets: [dataset],
						name: 'Hourly',
						command: '',
						thresholdDays: null,
						schedule: { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' },
					},
				],
			},
			at - 120,
		);
	const { db, event, timeline } = replay([flush, ...snapshot], 'confirmed');
	task(db, 'tank/data');
	expect(event().possible_cause).toMatchObject({
		name: 'ZFS snapshot',
		confidence: 'medium',
		detail: expect.stringContaining('Hourly'),
	});
	expect(timeline()).toMatchObject([{ source: 'txg', possible_cause: event().possible_cause }]);
	const other = replay([flush, ...snapshot], 'confirmed');
	task(other.db, 'tank/unrelated');
	expect(other.event().possible_cause).toMatchObject({
		confidence: 'low',
		detail: expect.not.stringContaining('Hourly'),
	});
	const scheduled = replay([flush], 'confirmed');
	task(scheduled.db, 'tank/data');
	expect(scheduled.timeline()).toMatchObject([
		{ scheduled: { name: 'Hourly' }, possible_cause: { schedule_only: true, confidence: 'low' } },
	]);
	expect(scheduled.event().possible_cause).toMatchObject({
		confidence: 'low',
		detail: expect.stringContaining('schedule only'),
	});
});

test('independent maintenance still explains a read without an application issuer', () => {
	const { event, timeline } = replay(
		[{ ...flush, source: 'zfs', process_name: 'Disk read (unknown process)' }, ...scrub()],
		'confirmed',
	);
	expect(event().possible_cause).toMatchObject({ name: 'ZFS scrub' });
	expect(timeline()).toMatchObject([{ possible_cause: event().possible_cause }]);
});
