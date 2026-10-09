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
		expect(new ScheduleMatcher([task({})]).match(activity({ pool: 'pool2' }))).toBeNull();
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
			datasets: ['tank/media'],
			thresholdDays: null,
			schedule: { minute: '30', hour: '02', dom: '*', month: '*', dow: '*' },
		});
		const at = Date.parse('2026-10-04T09:30:20Z') / 1000; // 02:30 PDT
		const base = { startedAt: at, source: 'file', operation: undefined, dataset: 'tank/media/photos' };
		const m = new ScheduleMatcher([cloud]).match(activity({ ...base, process: 'rclone' }));
		expect(m?.name).toBe('Offsite nightly');
		expect(m?.schedule).toBe('daily 02:30');
		expect(new ScheduleMatcher([cloud]).match(activity({ ...base, process: 'smbd' }))).toBeNull();
		expect(
			new ScheduleMatcher([cloud]).match(activity({ ...base, process: 'rclone', dataset: 'tank/docs' })),
		).toBeNull();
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
		const m = new ScheduleMatcher([smart]).match(activity({ startedAt: at, source: 'file', process: 'midclt' }));
		expect(m?.name).toBe(smart.command);
		expect(
			new ScheduleMatcher([smart]).match(activity({ startedAt: at, source: 'file', process: 'rsync' })),
		).toBeNull();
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
