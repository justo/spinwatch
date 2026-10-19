import { describe, expect, test } from 'bun:test';
import { buildJournalAttributions, SMART_TEST_PROCESS } from './journal';
import type { JournalEntry } from '../../probe-client';
import { ScheduleMatcher } from '../../../schedules/match';
import { attributionActivity } from '../../../schedules/annotate';
import type { StoredTask } from '../../../db/queries/scheduledTasks';

// A real SMART-test cron run on the VM rig (#228): cron's line and middlewared's sudo.
const fixture = Bun.file(
	`${import.meta.dir}/../../../../../../probe/test/hostsim/testdata/journalctl/smart-test-cron.json`,
);

// The probe's journal.parse, reduced to the fields it serves.
async function entries(): Promise<JournalEntry[]> {
	const text = await fixture.text();
	return text
		.trim()
		.split('\n')
		.map(line => {
			const r = JSON.parse(line) as Record<string, string>;
			return {
				at: new Date(Number(r.__REALTIME_TIMESTAMP) / 1000).toISOString(),
				unit: r._SYSTEMD_UNIT ?? '',
				comm: r._COMM || r.SYSLOG_IDENTIFIER || '',
				pid: Number(r._PID ?? 0),
				message: r.MESSAGE ?? '',
			};
		});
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
		expect(smart.raw_process_name).toBe('midclt');
		expect(smart.confidence).toBe('medium');
	});

	test('names the cron job it ran as', async () => {
		const smart = buildJournalAttributions(await entries(), WAKE, 'tank').find(
			a => a.process_name === SMART_TEST_PROCESS,
		)!;
		const m = new ScheduleMatcher([weekly]).match(
			attributionActivity({
				...smart,
				pool: smart.pool ?? null,
				dataset: null,
				raw_process_name: smart.raw_process_name ?? null,
				source: 'journal',
			}),
		);
		expect(m?.name).toBe('S.M.A.R.T. Test: Weekly');
		expect(m?.task_id).toBe(2);
	});

	test('the cron line itself names only the cronjob id, so it stays a plain cron cause', async () => {
		const cron = buildJournalAttributions(await entries(), WAKE, 'tank').find(a => a.process_name === 'cron');
		expect(cron).toBeDefined();
		expect(cron!.raw_process_name).toBeUndefined();
	});
});
