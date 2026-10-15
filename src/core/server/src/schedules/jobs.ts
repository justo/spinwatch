import type { MiddlewareJob } from '../db/queries/middlewareJobs';
import type { StoredTask } from '../db/queries/scheduledTasks';
import { kindFits, type Activity } from './match';

// Links activity to the middleware job that ran it (#237). See the row in
// src/core/server/CLAUDE.md.

// A job is created a moment before its work starts, and the probe samples
// maintenance on an interval, so the work can be seen a little either side.
const START_SLACK_SECONDS = 10;
const END_SLACK_SECONDS = 120;

export type Initiator = 'middleware' | 'shell' | 'user' | 'api' | 'unknown';

export type JobMatchDTO = {
	method: string;
	description: string;
	state: string;
	initiator: Initiator;
	user: string | null;
	started_at: number;
	finished_at: number | null;
};

// Null credentials mean middleware started the job itself (a schedule firing);
// UNIX_SOCKET is a midclt call on the NAS. Any other type that names a user is a
// login, whatever middleware calls it, so an unseen type still reads correctly.
export function classifyInitiator(job: MiddlewareJob): Initiator {
	const who = job.initiator;
	if (!who) return 'middleware';
	if (who.type === 'UNIX_SOCKET') return 'shell';
	if (who.type === 'API_KEY') return 'api';
	return who.username ? 'user' : 'unknown';
}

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
	match(a: Activity): JobMatchDTO | null {
		let best: MiddlewareJob | null = null;
		for (const { job, task } of this.candidates) {
			const end = (job.finishedAt ?? this.nowUnix) + END_SLACK_SECONDS;
			if (a.startedAt < job.startedAt - START_SLACK_SECONDS || a.startedAt > end) continue;
			if (!kindFits(task, a)) continue;
			if (!best || job.startedAt > best.startedAt) best = job;
		}
		if (!best) return null;
		return {
			method: best.method,
			description: best.description,
			state: best.state,
			initiator: classifyInitiator(best),
			user: best.initiator?.username ?? null,
			started_at: best.startedAt,
			finished_at: best.finishedAt,
		};
	}
}
