import { describe, expect, test } from 'bun:test';
import { buildJournalAttributions, SMART_TEST_PROCESS } from './journal';
import type { JournalEntry } from '../../probe-client';
import { ScheduleMatcher } from '../../../schedules/match';
import { attributionActivity } from '../../../schedules/annotate';
import type { StoredTask } from '../../../db/queries/scheduledTasks';
import { selectPrimary } from '../stages/selectPrimary';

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
