import type { MiddlewareJob } from '../db/queries/middlewareJobs';
import type { StoredTask } from '../db/queries/scheduledTasks';
import { kindFits, type Activity } from './match';

// Tells whether the job behind an activity was started by a caller rather than
// by middleware's own scheduler (#237). See the row in src/core/server/AGENTS.md.

// A job is created a moment before its work starts, and the probe samples
// maintenance on an interval, so the work can be seen a little either side.
const START_SLACK_SECONDS = 10;
const END_SLACK_SECONDS = 120;

function taskFor(job: MiddlewareJob, tasks: StoredTask[]): StoredTask | null {
	if (job.kind === 'scrub') {
		if (!job.pool) return null;
		return {
			kind: 'scrub',
			taskId: 0,
			name: '',
			pool: job.pool,
			datasets: [job.pool],
			command: '',
			thresholdDays: null,
			schedule: { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' },
			timezone: 'UTC',
			firstSeenAt: 0,
			retiredAt: null,
		};
	}
	const versions = tasks.filter(t => t.kind === job.kind && t.taskId === job.taskId);
	const current = versions.filter(t => t.firstSeenAt <= job.startedAt).at(-1);
	return current ?? versions[0] ?? null;
}

export class JobMatcher {
	private readonly candidates: { job: MiddlewareJob; task: StoredTask }[];

	constructor(
		jobs: MiddlewareJob[],
		tasks: StoredTask[],
		private readonly nowUnix: number,
	) {
		this.candidates = jobs.flatMap(job => {
			const task = taskFor(job, tasks);
			return task ? [{ job, task }] : [];
		});
	}

	get empty(): boolean {
		return this.candidates.length === 0;
	}

	// The job that started closest before the activity, among those of the
	// right kind whose run covers its start.
	match(a: Activity): MiddlewareJob | null {
		let best: MiddlewareJob | null = null;
		for (const { job, task } of this.candidates) {
			const end = (job.finishedAt ?? this.nowUnix) + END_SLACK_SECONDS;
			if (a.startedAt < job.startedAt - START_SLACK_SECONDS || a.startedAt > end) continue;
			if (!kindFits(task, a)) continue;
			if (!best || job.startedAt > best.startedAt) best = job;
		}
		return best;
	}

	// Match only the recorded run, with no sampling slack. The replication
	// engine can inspect snapshots outside the configured datasets. Such a
	// read needs one unambiguous job and a captured engine parent.
	replicationAt(a: Activity, engineRead: boolean): MiddlewareJob | null {
		let match: MiddlewareJob | null = null;
		for (const { job, task } of this.candidates) {
			if (job.method !== 'replication.run' || task.kind !== 'replication') continue;
			if (job.startedAt > a.startedAt || (job.finishedAt ?? this.nowUnix) < a.startedAt) continue;
			if (task.firstSeenAt > job.startedAt || (task.retiredAt !== null && task.retiredAt < a.startedAt)) continue;
			if (!engineRead && !kindFits(task, a)) continue;
			if (match) return null;
			match = job;
		}
		return match;
	}

	// Null credentials are middleware's scheduler; anything else is a caller —
	// a login, an API key or a shell midclt — and so not the schedule.
	startedByCaller(a: Activity): boolean {
		return this.match(a)?.initiator != null;
	}
}
