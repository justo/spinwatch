import { describe, expect, test } from 'bun:test';
import { ScheduleMatcher, type Activity } from './match';
import type { StoredTask } from '../db/queries/scheduledTasks';

// 2026-10-04 is a Sunday; the NAS is in Los Angeles, so 00:00 local is 07:00 UTC.
const SUNDAY_MIDNIGHT_LA = Date.parse('2026-10-04T07:00:00Z') / 1000;

function task(over: Partial<StoredTask>): StoredTask {
	return {
		kind: 'scrub',
		taskId: 1,
		name: '',
		pool: 'tank',
		datasets: ['tank'],
		command: '',
		thresholdDays: 35,
		schedule: { minute: '00', hour: '00', dom: '*', month: '*', dow: '7' },
		timezone: 'America/Los_Angeles',
		firstSeenAt: 0,
		retiredAt: null,
		...over,
	};
}

function activity(over: Partial<Activity>): Activity {
	return {
		startedAt: SUNDAY_MIDNIGHT_LA + 40,
		pool: 'tank',
		dataset: null,
		process: null,
		rawProcess: null,
		source: 'maintenance',
		operation: 'scrub',
		...over,
	};
}

describe('ScheduleMatcher', () => {
	test('names a scrub after its schedule', () => {
		const m = new ScheduleMatcher([task({})]).match(activity({}));
		expect(m).toEqual({
			kind: 'scrub',
			task_id: 1,
			name: 'Scrub of tank',
			schedule: 'Sundays 00:00, threshold 35 days',
			fired_at: SUNDAY_MIDNIGHT_LA,
		});
	});

	test('a scrub on another pool is not this schedule', () => {
		const matcher = new ScheduleMatcher([task({})]);
		expect(matcher.match(activity({}))?.task_id).toBe(1);
		expect(matcher.match(activity({ pool: 'pool2' }))).toBeNull();
	});

	test('the same scrub started by hand at another time is not scheduled', () => {
		expect(new ScheduleMatcher([task({})]).match(activity({ startedAt: SUNDAY_MIDNIGHT_LA + 3 * 3600 }))).toBeNull();
	});

	test('a scrub wake recorded as a zfs attribution matches too', () => {
		const m = new ScheduleMatcher([task({})]).match(
			activity({ source: 'zfs', process: 'ZFS scrub', operation: undefined }),
		);
		expect(m?.kind).toBe('scrub');
	});

	test('cloud sync matches rclone on its dataset, under the task name', () => {
		const cloud = task({
			kind: 'cloudsync',
			name: 'Offsite nightly',
			datasets: ['tank/shared'],
			thresholdDays: null,
			schedule: { minute: '30', hour: '02', dom: '*', month: '*', dow: '*' },
		});
		const at = Date.parse('2026-10-04T09:30:20Z') / 1000; // 02:30 PDT
		const base = { startedAt: at, source: 'activity', operation: undefined, dataset: 'tank/shared/photos' };
		const matcher = new ScheduleMatcher([cloud]);
		const m = matcher.match(activity({ ...base, process: 'rclone' }));
		expect(m?.name).toBe('Offsite nightly');
		expect(m?.schedule).toBe('daily 02:30');
		expect(matcher.match(activity({ ...base, process: 'smbd' }))).toBeNull();
		expect(matcher.match(activity({ ...base, process: 'rclone', dataset: 'tank/docs' }))).toBeNull();
	});

	test('cloud backup matches restic on its source dataset, not the rclone listing 27 runs first (#323)', () => {
		const backup = task({
			kind: 'cloud_backup',
			name: 'Offsite restic',
			datasets: ['tank/shared'],
			thresholdDays: null,
			schedule: { minute: '30', hour: '02', dom: '*', month: '*', dow: '*' },
		});
		const at = Date.parse('2026-10-04T09:30:03Z') / 1000;
		const base = { startedAt: at, source: 'activity', operation: undefined, dataset: 'tank/shared' };
		expect(new ScheduleMatcher([backup]).match(activity({ ...base, process: 'restic' }))?.name).toBe('Offsite restic');
		expect(new ScheduleMatcher([backup]).match(activity({ ...base, process: 'rclone' }))).toBeNull();
		expect(
			new ScheduleMatcher([backup]).match(activity({ ...base, process: 'restic', dataset: 'tank/shared/photos' }))
				?.name,
		).toBe('Offsite restic');
		expect(
			new ScheduleMatcher([backup]).match(activity({ ...base, process: 'restic', dataset: 'tank/docs' })),
		).toBeNull();
	});

	test('one matcher judges each repeat of the same activity by its own time', () => {
		const at = SUNDAY_MIDNIGHT_LA;
		const nightly = { minute: '0', hour: '0', dom: '*', month: '*', dow: '*' };
		const m = new ScheduleMatcher([
			task({ kind: 'rsync', taskId: 1, name: 'LA', schedule: nightly, retiredAt: at + 2 * 86_400 }),
			task({ kind: 'rsync', taskId: 2, name: 'UTC', schedule: nightly, timezone: 'UTC' }),
		]);
		const run = (startedAt: number) => m.match(activity({ source: 'activity', process: 'rsync', startedAt }))?.name;
		expect([at + 5, at + 3600, at + 17 * 3600, at + 86_400, at + 3 * 86_400].map(run)).toEqual([
			'LA',
			undefined,
			'UTC',
			'LA',
			undefined,
		]);
	});

	test('a cron job matches the program its command runs', () => {
		const smart = task({
			kind: 'cron',
			name: '',
			pool: '',
			datasets: [],
			command: '/usr/bin/midclt call disk.smart_test SHORT \'["*"]\'',
			thresholdDays: null,
			schedule: { minute: '00', hour: '03', dom: '*', month: '*', dow: '*' },
		});
		const at = Date.parse('2026-10-04T10:00:05Z') / 1000; // 03:00 PDT
		const m = new ScheduleMatcher([smart]).match(activity({ startedAt: at, source: 'activity', process: 'midclt' }));
		expect(m?.name).toBe(smart.command);
		expect(
			new ScheduleMatcher([smart]).match(activity({ startedAt: at, source: 'activity', process: 'rsync' })),
		).toBeNull();
	});

	test('a cron job matches its programs and the script it runs, never its other arguments', () => {
		const job = task({
			kind: 'cron',
			pool: '',
			datasets: [],
			thresholdDays: null,
			command: 'cd /tmp && FOO=1 python3 /root/backup.py --dest archive; rsync -a /mnt/tank/shared /mnt/tank/backup',
			schedule: { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' },
		});
		const m = (process: string, pool = 'tank') =>
			new ScheduleMatcher([job]).match(activity({ source: 'activity', process, pool }));
		expect(m('python3')).not.toBeNull();
		expect(m('backup.py')).not.toBeNull();
		expect(m('rsync')).not.toBeNull();
		expect(m('archive')).toBeNull();
		expect(m('backup')).toBeNull();
	});

	test('a cron job that names a pool by path does not match activity on another pool', () => {
		const job = task({
			kind: 'cron',
			pool: '',
			datasets: [],
			thresholdDays: null,
			command: 'dd if=/dev/zero of=/mnt/pool2/x bs=1M count=8',
			schedule: { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' },
		});
		expect(
			new ScheduleMatcher([job]).match(activity({ source: 'activity', process: 'dd', pool: 'pool2' })),
		).not.toBeNull();
		expect(new ScheduleMatcher([job]).match(activity({ source: 'activity', process: 'dd', pool: 'tank' }))).toBeNull();
	});

	test('between two tasks, the one that fired closest before the activity wins, then the more specific', () => {
		const hourly = { minute: '0', hour: '*', dom: '*', month: '*', dow: '*' };
		const snapshot = task({
			kind: 'snapshot',
			taskId: 4,
			datasets: ['tank'],
			thresholdDays: null,
			schedule: hourly,
			firstSeenAt: 500,
		});
		const rsync = task({
			kind: 'rsync',
			taskId: 6,
			name: 'Mirror',
			datasets: ['tank'],
			thresholdDays: null,
			schedule: hourly,
			firstSeenAt: 100,
		});
		const both = activity({ source: 'txg', process: 'rsync', operation: undefined });
		expect(new ScheduleMatcher([snapshot, rsync]).match(both)?.kind).toBe('rsync');
		expect(new ScheduleMatcher([rsync, snapshot]).match(both)?.kind).toBe('rsync');

		const everyMinute = task({ ...snapshot, taskId: 5, schedule: { ...hourly, minute: '*' } });
		const later = activity({
			startedAt: SUNDAY_MIDNIGHT_LA + 120,
			source: 'txg',
			process: 'rsync',
			operation: undefined,
		});
		expect(new ScheduleMatcher([rsync, everyMinute]).match(later)?.task_id).toBe(5);
	});

	test("the probe's snapshot zevents name their periodic snapshot task, prune included (#338)", () => {
		const snapshot = task({
			kind: 'snapshot',
			datasets: ['tank/media'],
			thresholdDays: null,
			schedule: { minute: '00', hour: '*', dom: '*', month: '*', dow: '*' },
		});
		for (const process of ['ZFS snapshot', 'ZFS snapshot destroy']) {
			const a = activity({ source: 'zfs', process, dataset: 'tank/media', operation: undefined });
			expect(new ScheduleMatcher([snapshot]).match(a)?.kind).toBe('snapshot');
		}
		const elsewhere = activity({ source: 'zfs', process: 'ZFS snapshot', dataset: 'tank/other', operation: undefined });
		expect(new ScheduleMatcher([snapshot]).match(elsewhere)).toBeNull();
		const replication = task({ ...snapshot, kind: 'replication' });
		const a = activity({ source: 'zfs', process: 'ZFS snapshot', dataset: 'tank/media', operation: undefined });
		expect(new ScheduleMatcher([replication]).match(a)).toBeNull();
	});

	test('a snapshot or replication task cannot claim a verified named writer through its flush', () => {
		const hourly = { minute: '00', hour: '*', dom: '*', month: '*', dow: '*' };
		const tasks = [
			task({ kind: 'snapshot', thresholdDays: null, schedule: hourly }),
			task({ kind: 'replication', taskId: 2, thresholdDays: null, schedule: hourly }),
		];
		const writer = (process: string) =>
			activity({ source: 'txg_writer', process, rawProcess: process, operation: undefined });
		expect(new ScheduleMatcher(tasks).match(writer('smbd'))).toBeNull();
		expect(new ScheduleMatcher(tasks).match(writer('zettarepl'))).not.toBeNull();
		const flush = activity({ source: 'txg', process: 'ZFS txg sync', operation: undefined });
		expect(new ScheduleMatcher(tasks).match(flush)).not.toBeNull();
	});

	test('a task retired before the activity cannot have started it', () => {
		const retired = task({ retiredAt: SUNDAY_MIDNIGHT_LA - 60 });
		expect(new ScheduleMatcher([retired]).match(activity({}))).toBeNull();
	});

	test('a renamed task keeps the name it had at the time', () => {
		const before = task({ name: 'Old name', firstSeenAt: 100, retiredAt: SUNDAY_MIDNIGHT_LA + 3600 });
		const after = task({ name: 'New name', firstSeenAt: SUNDAY_MIDNIGHT_LA + 3600 });
		expect(new ScheduleMatcher([after, before]).match(activity({}))?.name).toBe('Old name');
	});
});
