import { describe, expect, test } from 'bun:test';
import { classifyInitiator, JobMatcher } from './jobs';
import type { MiddlewareJob } from '../db/queries/middlewareJobs';
import type { StoredTask } from '../db/queries/scheduledTasks';
import type { Activity } from './match';

const T = 1_792_038_721;

const job = (over: Partial<MiddlewareJob>): MiddlewareJob => ({
	jobId: 108,
	method: 'pool.scrub.scrub',
	kind: 'scrub',
	pool: 'pool1',
	taskId: null,
	description: "Scrub of pool 'pool1'",
	state: 'SUCCESS',
	startedAt: T,
	finishedAt: T + 62,
	initiator: null,
	...over,
});

const scrubSpan = (over: Partial<Activity> = {}): Activity => ({
	startedAt: T + 9,
	pool: 'pool1',
	dataset: null,
	process: null,
	rawProcess: null,
	source: 'maintenance',
	operation: 'scrub',
	...over,
});

const cronTask: StoredTask = {
	kind: 'cron',
	taskId: 2,
	name: 'SpinWatch job probe',
	pool: '',
	datasets: [],
	command: 'dd if=/dev/urandom of=/mnt/pool2/jobprobe.bin bs=1M count=4 conv=fsync',
	thresholdDays: null,
	schedule: { minute: '32', hour: '21', dom: '*', month: '*', dow: '*' },
	timezone: 'America/Los_Angeles',
	firstSeenAt: 0,
	retiredAt: null,
};

describe('classifyInitiator', () => {
	test('reads what the rig recorded, and degrades an unseen login type to its user', () => {
		expect(classifyInitiator(job({ initiator: null }))).toBe('middleware');
		expect(classifyInitiator(job({ initiator: { type: 'UNIX_SOCKET', username: 'root' } }))).toBe('shell');
		expect(classifyInitiator(job({ initiator: { type: 'LOGIN_PASSWORD', username: 'truenas_admin' } }))).toBe('user');
		expect(classifyInitiator(job({ initiator: { type: 'API_KEY', username: 'ops' } }))).toBe('api');
		expect(classifyInitiator(job({ initiator: { type: 'SOMETHING_NEW', username: 'ops' } }))).toBe('user');
		expect(classifyInitiator(job({ initiator: { type: 'SOMETHING_NEW', username: null } }))).toBe('unknown');
	});
});

describe('JobMatcher', () => {
	test('names the scrub job behind a scrub span on its pool', () => {
		const m = new JobMatcher([job({})], [], T + 600).match(scrubSpan());
		expect(m).toMatchObject({ method: 'pool.scrub.scrub', initiator: 'middleware', started_at: T });
		expect(new JobMatcher([job({})], [], T + 600).match(scrubSpan({ pool: 'pool2' }))).toBeNull();
		expect(new JobMatcher([job({})], [], T + 600).match(scrubSpan({ startedAt: T + 3600 }))).toBeNull();
	});

	test('names the cron job behind its program through the task registry', () => {
		const run = job({
			jobId: 98,
			method: 'cronjob.run',
			kind: 'cron',
			pool: null,
			taskId: 2,
			finishedAt: T,
			initiator: { type: 'LOGIN_PASSWORD', username: 'truenas_admin' },
		});
		const dd: Activity = {
			startedAt: T + 1,
			pool: 'pool2',
			dataset: 'pool2',
			process: 'dd',
			rawProcess: 'dd',
			source: 'file',
		};
		expect(new JobMatcher([run], [cronTask], T + 600).match(dd)).toMatchObject({
			initiator: 'user',
			user: 'truenas_admin',
		});
		expect(new JobMatcher([run], [], T + 600).match(dd)).toBeNull();
	});

	test('a running job covers activity until now', () => {
		const live = job({ finishedAt: null, state: 'RUNNING' });
		expect(new JobMatcher([live], [], T + 7200).match(scrubSpan({ startedAt: T + 3600 }))).not.toBeNull();
	});
});
