import { describe, expect, test } from 'bun:test';
import { openMemoryDb } from '../index';
import { loadJobs, pruneJobs, readJobs, upsertJobs, JOB_RETENTION_SECONDS } from './middlewareJobs';

// The probe's /platform/jobs body for the rig's shell-started scrub, first as
// the live event saw it, then as it reads once the midclt session closed.
const running = {
	jobs: [
		{
			id: 96,
			method: 'pool.scrub.scrub',
			kind: 'scrub',
			pool: 'pool2',
			description: "Scrub of pool 'pool2'",
			state: 'RUNNING',
			started_at: '2026-10-15T04:29:01Z',
			initiator: { type: 'UNIX_SOCKET', username: 'root' },
		},
	],
};
const finished = {
	jobs: [{ ...running.jobs[0], state: 'SUCCESS', finished_at: '2026-10-15T04:29:17Z', initiator: null }],
};
const STARTED = Date.parse('2026-10-15T04:29:01Z') / 1000;

describe('readJobs', () => {
	test('reads the probe shape and drops what it cannot', () => {
		const jobs = readJobs({ jobs: [...running.jobs, { id: 'x' }, { id: 3, method: 'cronjob.run', kind: 'cron' }] });
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({ jobId: 96, pool: 'pool2', startedAt: STARTED, initiator: { type: 'UNIX_SOCKET' } });
	});
});

describe('upsertJobs', () => {
	test('a later record finishes the job without forgetting who started it', () => {
		const db = openMemoryDb();
		upsertJobs(db, readJobs(running));
		upsertJobs(db, readJobs(finished));
		const [job] = loadJobs(db, STARTED, STARTED + 60);
		expect(job).toMatchObject({
			state: 'SUCCESS',
			finishedAt: STARTED + 16,
			initiator: { type: 'UNIX_SOCKET', username: 'root' },
		});
	});

	test('a reused id after a middleware restart is a separate job', () => {
		const db = openMemoryDb();
		upsertJobs(db, readJobs(running));
		upsertJobs(db, readJobs({ jobs: [{ ...running.jobs[0], started_at: '2026-10-15T06:00:00Z' }] }));
		expect(loadJobs(db, 0, STARTED + 86400)).toHaveLength(2);
	});

	test('old jobs are pruned', () => {
		const db = openMemoryDb();
		upsertJobs(db, readJobs(finished));
		pruneJobs(db, STARTED + JOB_RETENTION_SECONDS + 1);
		expect(loadJobs(db, 0, STARTED + 86400)).toHaveLength(0);
	});
});
