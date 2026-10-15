import type { Database } from 'bun:sqlite';
import { loadScheduledTasks } from '../db/queries/scheduledTasks';
import { loadJobs } from '../db/queries/middlewareJobs';
import { ScheduleMatcher, type Activity, type ScheduledMatchDTO } from './match';
import { JobMatcher, type JobMatchDTO } from './jobs';

// Read-time, not stored on the activity rows: the registry and the job feed both
// arrive after the activity they name, and a match stays derivable at any time.

type Scheduled<T> = T & { scheduled: ScheduledMatchDTO | null; job: JobMatchDTO | null };

// A job someone started is not the schedule, even at the scheduled minute.
const STARTED_BY_HAND = new Set(['shell', 'user', 'api']);

function annotate<T>(db: Database, rows: T[], toActivity: (row: T) => Activity | null): Scheduled<T>[] {
	const activities = rows.map(toActivity);
	let earliest = Infinity;
	let latest = -Infinity;
	for (const a of activities) {
		if (!a) continue;
		if (a.startedAt < earliest) earliest = a.startedAt;
		if (a.startedAt > latest) latest = a.startedAt;
	}
	if (earliest === Infinity) return rows.map(row => ({ ...row, scheduled: null, job: null }));
	const tasks = loadScheduledTasks(db, earliest);
	const schedules = new ScheduleMatcher(tasks);
	const jobs = new JobMatcher(loadJobs(db, earliest - 3600, latest), tasks, Math.floor(Date.now() / 1000));
	return rows.map((row, i) => {
		const activity = activities[i];
		if (!activity) return { ...row, scheduled: null, job: null };
		const job = jobs.empty ? null : jobs.match(activity);
		const scheduled = schedules.empty || (job && STARTED_BY_HAND.has(job.initiator)) ? null : schedules.match(activity);
		return { ...row, scheduled, job };
	});
}

type SessionLike = {
	started_at: number;
	pool: string;
	dataset: string | null;
	process_name: string;
	raw_process?: string | null;
};

export function annotateSessions<T extends SessionLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, r => ({
		startedAt: r.started_at,
		pool: r.pool,
		dataset: r.dataset,
		process: r.process_name,
		rawProcess: r.raw_process ?? null,
		source: 'file',
	}));
}

type SpanLike = { started_at: number; pool: string; kind: string };

export function annotateMaintenance<T extends SpanLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, r => ({
		startedAt: r.started_at,
		pool: r.pool,
		dataset: null,
		process: null,
		rawProcess: null,
		source: 'maintenance',
		operation: r.kind,
	}));
}

type AttributionLike = {
	first_event_at: number;
	pool: string | null;
	dataset: string | null;
	process_name: string;
	raw_process_name: string | null;
	source: string;
};

export function annotateAttributions<T extends AttributionLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, r => ({
		startedAt: r.first_event_at,
		pool: r.pool ?? '',
		dataset: r.dataset,
		process: r.process_name,
		rawProcess: r.raw_process_name,
		source: r.source,
	}));
}

// A wake row carries its primary attribution inline under waker_* names.
type WakeLike = {
	pool: string | null;
	waker_process: string | null;
	waker_raw_process: string | null;
	waker_dataset: string | null;
	waker_first_event_at: number | null;
	attribution_source: string | null;
};

export function annotateWakes<T extends WakeLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, r =>
		r.waker_process && r.waker_first_event_at !== null
			? {
					startedAt: r.waker_first_event_at,
					pool: r.pool ?? '',
					dataset: r.waker_dataset,
					process: r.waker_process,
					rawProcess: r.waker_raw_process,
					source: r.attribution_source ?? 'file',
				}
			: null,
	);
}
