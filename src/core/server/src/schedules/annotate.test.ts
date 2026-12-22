import { expect, test } from 'bun:test';
import { openMemoryDb } from '../db';
import { upsertIdentity } from '../db/identities';
import { reconcileScheduledTasks } from '../db/queries/scheduledTasks';
import { upsertJobs, type MiddlewareJob } from '../db/queries/middlewareJobs';
import { annotateAttributions, annotateWakes } from './annotate';

const at = Date.UTC(2026, 9, 5, 5) / 1000;
const job: MiddlewareJob = {
	jobId: 1,
	method: 'replication.run',
	kind: 'replication',
	pool: null,
	taskId: 1,
	description: '',
	state: 'SUCCESS',
	startedAt: at,
	finishedAt: at + 40,
	initiator: null,
};

function fixture(parentProcess = 'middlewared (ze', containerId = '') {
	const db = openMemoryDb();
	reconcileScheduledTasks(
		db,
		{
			timezone: 'UTC',
			covered: ['replication'],
			tasks: [1, 2].map(taskId => ({
				kind: 'replication',
				taskId,
				name: 'Nightly copy ' + taskId,
				command: '',
				thresholdDays: null,
				datasets: ['source/data', 'backup/archive' + taskId],
				schedule: { minute: '0', hour: '5', dom: '*', month: '*', dow: '*' },
			})),
		},
		at - 100,
	);
	const identity_id = upsertIdentity(
		db,
		{
			rawProcess: 'zfs',
			process: 'zfs',
			parentProcess,
			commandLine: 'zfs list -t snapshot',
			containerId,
			containerName: '',
			runtime: '',
			userId: 0,
			cgroupPath: '',
			containerImage: '',
			composeProject: '',
			composeService: '',
			knownCause: null,
			kbFingerprint: '',
		},
		at,
	);
	const reader = {
		identity_id,
		pool: 'other',
		waker_process: 'zfs',
		waker_raw_process: 'zfs',
		waker_dataset: null,
		waker_first_event_at: at,
		attribution_source: 'disk_read',
	};
	return { db, reader };
}

const flush = {
	pool: 'backup',
	process_name: 'ZFS metadata sync',
	raw_process_name: null,
	dataset: null,
	first_event_at: at + 1,
	source: 'txg',
};

test('a local replication matches each local dataset and uses the job to distinguish the destination task', () => {
	const { db } = fixture();
	upsertJobs(db, [{ ...job, taskId: 2 }]);
	const items = annotateAttributions(db, [
		flush,
		{ ...flush, pool: 'source' },
		{ ...flush, pool: 'backup2' },
		{ ...flush, dataset: 'backup/archive2/child' },
		{ ...flush, dataset: 'backup/elsewhere' },
		{ ...flush, source: 'txg_writer', process_name: 'editor' },
	]);
	expect(items.map(item => item.scheduled?.task_id)).toEqual([2, 2, undefined, 2, undefined, undefined]);
	expect(items[0]).toMatchObject({ source: 'txg', scheduled: { kind: 'replication', running: true } });
	expect(annotateAttributions(db, [{ ...flush, first_event_at: at + 41 }])[0]?.scheduled?.running).toBeUndefined();
});

for (const parent of ['middlewared (ze', 'mw-zettarepl']) {
	test('a pool-only read by a child of ' + parent + ' needs one running replication job', () => {
		const { db, reader } = fixture(parent);
		const match = () => annotateWakes(db, [reader])[0]?.scheduled;
		expect(match()).toBeNull();
		upsertJobs(db, [job]);
		expect(match()).toMatchObject({ kind: 'replication', name: 'Nightly copy 1', running: true });
		expect(
			annotateAttributions(db, [
				{ ...flush, pool: reader.pool, process_name: 'zfs', identity_id: reader.identity_id, source: 'disk_read' },
			])[0]?.scheduled,
		).toEqual(match());
		for (const changed of [
			{ waker_first_event_at: at + 41 },
			{ waker_dataset: 'other/data' },
			{ identity_id: null },
			{ attribution_source: 'txg' },
		]) {
			expect(annotateWakes(db, [{ ...reader, ...changed }])[0]?.scheduled).toBeNull();
		}
		upsertJobs(db, [{ ...job, jobId: 2, taskId: 2 }]);
		expect(match()).toBeNull();
	});
}

test('a shell, a container and a manual run cannot explain an off-task pool by schedule', () => {
	for (const [parent, container] of [
		['sh', ''],
		['mw-zettarepl', 'abc'],
	]) {
		const { db, reader } = fixture(parent, container);
		upsertJobs(db, [job]);
		expect(annotateWakes(db, [reader])[0]?.scheduled).toBeNull();
	}
	const { db, reader } = fixture();
	upsertJobs(db, [{ ...job, initiator: 'API_KEY' }]);
	expect(annotateWakes(db, [reader])[0]?.scheduled).toBeNull();
	expect(annotateAttributions(db, [flush])[0]?.scheduled).toBeNull();
});

test('an older job without a finish time cannot confirm the next scheduled run', () => {
	const { db, reader } = fixture();
	upsertJobs(db, [{ ...job, startedAt: at - 60, state: 'RUNNING', finishedAt: null }]);
	expect(annotateWakes(db, [reader])[0]?.scheduled).toBeNull();
	expect(annotateAttributions(db, [flush])[0]?.scheduled?.running).toBeUndefined();
});
