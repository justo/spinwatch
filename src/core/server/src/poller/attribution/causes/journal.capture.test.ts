import { describe, expect, test } from 'bun:test';
import { buildJournalAttributions, SMART_TEST_PROCESS } from './journal';
import { causeGuidanceId } from './guidance';
import type { JournalEntry } from '../../probe-client';
import { ScheduleMatcher } from '../../../schedules/match';
import { attributionActivity } from '../../../schedules/annotate';
import type { StoredTask } from '../../../db/queries/scheduledTasks';
import { selectPrimary } from '../stages/selectPrimary';
import type { WakeAttribution } from '../../../db';

// A real SMART-test cron run on the VM rig (#228), as the probe serves it: the
// probe's own journal test derives this file from the raw capture.
const fixture = Bun.file(
	`${import.meta.dir}/../../../../../../probe/test/hostsim/testdata/journalctl/smart-test-cron.entries.json`,
);

async function entries(): Promise<JournalEntry[]> {
	return (await fixture.json()) as JournalEntry[];
}

const WAKE = new Date(1792379524 * 1000); // seconds after the sudo record

const weekly: StoredTask = {
	kind: 'cron',
	taskId: 2,
	name: 'S.M.A.R.T. Test: Weekly',
	pool: '',
	datasets: [],
	command: 'midclt call disk.smart_test SHORT \'["*"]\'',
	thresholdDays: null,
	schedule: { minute: '12', hour: '20', dom: '*', month: '*', dow: '*' },
	timezone: 'America/Los_Angeles',
	firstSeenAt: 0,
	retiredAt: null,
};

describe('journal capture: SMART test as a cron job (25.10)', () => {
	test('middlewared sudo running disk.smart_test is a SMART-test cause, not a bare sudo', async () => {
		const attrs = buildJournalAttributions(await entries(), WAKE, 'tank');
		const names = attrs.map(a => a.process_name);
		expect(names).toContain(SMART_TEST_PROCESS);
		expect(names).not.toContain('sudo');
		expect(names).not.toContain('midclt');
		const smart = attrs.find(a => a.process_name === SMART_TEST_PROCESS)!;
		expect(smart.detail).toBe('SMART short test · middlewared.service');
		expect(smart.raw_process_name).toBe('disk.smart_test SHORT');
		expect(smart.confidence).toBe('medium');
	});

	test('wins primary over the bare daemon lines of its own run', async () => {
		const attrs = selectPrimary(buildJournalAttributions(await entries(), WAKE, 'tank'), { wakeAt: WAKE });
		expect(attrs.find(a => a.is_primary)?.process_name).toBe(SMART_TEST_PROCESS);
	});

	test('leaves a same-second tie with a file cause to the file cause', async () => {
		const file: WakeAttribution = {
			process_name: 'rsync',
			pool: 'tank',
			source: 'file',
			read_seconds: 3,
			write_seconds: 0,
			first_event_at: 1792379521,
			last_event_at: 1792379521,
			confidence: 'medium',
			score: 0.8,
		};
		const attrs = selectPrimary([file, ...buildJournalAttributions(await entries(), WAKE, 'tank')], {
			wakeAt: WAKE,
		});
		expect(attrs.find(a => a.is_primary)?.process_name).toBe('rsync');
	});

	test('folds only one cron run into the test when another job fires in the same minute', async () => {
		const all = await entries();
		const at = all.find(e => /cronjob\.run/.test(e.message))!.at;
		const other: JournalEntry[] = [
			{ ...all[1]!, pid: 9001 },
			{ ...all[2]!, pid: 9002, at, message: '(root) CMD (midclt call cronjob.run 7 true > /dev/null 2> /dev/null)' },
		];
		// Without cron's own reload line, so any cron cause left is the other job's.
		const attrs = buildJournalAttributions([...all.slice(1, 3), ...other, ...all.slice(3)], WAKE, 'tank');
		expect(attrs.filter(a => a.process_name === SMART_TEST_PROCESS).map(a => a.pid)).toEqual([8538]);
		expect(attrs.filter(a => a.process_name === 'cron')).toHaveLength(1);
	});

	test("folds the cron run that started it, keeping only cron's own reload as a cron cause", async () => {
		const attrs = buildJournalAttributions(await entries(), WAKE, 'tank');
		const smart = attrs.find(a => a.process_name === SMART_TEST_PROCESS)!;
		expect(smart.pid).toBe(8538);
		expect(attrs.filter(a => a.process_name === 'cron').map(a => a.pid)).toEqual([2916]);
	});

	test('names the cron job it ran as, by test type', async () => {
		const smart = buildJournalAttributions(await entries(), WAKE, 'tank').find(
			a => a.process_name === SMART_TEST_PROCESS,
		)!;
		const activity = attributionActivity({
			...smart,
			pool: smart.pool ?? null,
			dataset: null,
			raw_process_name: smart.raw_process_name ?? null,
			source: 'journal',
		});
		const long: StoredTask = {
			...weekly,
			taskId: 3,
			name: 'S.M.A.R.T. Test: Monthly',
			command: weekly.command.replace('SHORT', 'LONG'),
		};
		const other: StoredTask = {
			...weekly,
			taskId: 4,
			name: 'Snapshots',
			command: 'midclt call pool.snapshottask.run 3',
		};
		expect(new ScheduleMatcher([long, other]).match(activity)).toBeNull();
		const m = new ScheduleMatcher([long, other, weekly]).match(activity);
		expect(m?.name).toBe('S.M.A.R.T. Test: Weekly');
		expect(m?.task_id).toBe(2);
	});
});

describe('journal capture: middlewared is named by the KB (#180)', () => {
	test('its `asyncio_loop` lines are recorded as middlewared, keeping the comm', async () => {
		const attrs = buildJournalAttributions(await entries(), WAKE, 'tank');
		expect(attrs.map(a => a.process_name)).not.toContain('asyncio_loop');
		const mw = attrs.find(a => a.process_name === 'middlewared')!;
		expect(mw.raw_process_name).toBe('asyncio_loop');
		expect(mw.enrichment_source).toBe('knowledge');
		expect(mw.confidence).toBe('medium');
		expect(causeGuidanceId('journal', mw.process_name)).toBe('truenas-middlewared');
	});

	test('matches a snapshot task the way a file-path middlewared does', async () => {
		const mw = buildJournalAttributions(await entries(), WAKE, 'tank').find(a => a.process_name === 'middlewared')!;
		const activity = attributionActivity({
			...mw,
			pool: mw.pool ?? null,
			dataset: null,
			raw_process_name: mw.raw_process_name ?? null,
			source: 'journal',
		});
		const snapshots: StoredTask = { ...weekly, kind: 'snapshot', taskId: 5, name: 'Hourly', pool: 'tank', command: '' };
		expect(new ScheduleMatcher([snapshots]).match(activity)?.task_id).toBe(5);
	});
});

describe('SMART tests in the journal', () => {
	const at = (s: number) => new Date(s * 1000).toISOString();
	const sudo = (pid: number, s: number, type: string, unit = 'middlewared.service'): JournalEntry => ({
		at: at(s),
		unit,
		comm: 'sudo',
		pid,
		message: `@cee:{"sudo":{"accept":{"runargv":["/bin/midclt","call","disk.smart_test","${type}","[\\"*\\"]"]}}}`,
	});

	test('two tests in one window stay two, each with its own type', () => {
		const attrs = buildJournalAttributions([sudo(100, 960, 'SHORT'), sudo(200, 998, 'LONG')], new Date(1000_000), null);
		expect(attrs.map(a => [a.pid, a.detail])).toEqual([
			[100, 'SMART short test · middlewared.service'],
			[200, 'SMART long test · middlewared.service'],
		]);
	});

	test('a test logged with no unit has no dangling separator', () => {
		const [a] = buildJournalAttributions([sudo(100, 990, 'SHORT', '')], new Date(1000_000), null);
		expect(a!.detail).toBe('SMART short test');
	});
});
