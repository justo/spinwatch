import type { Database } from 'bun:sqlite';
import { isTxgWriterSource } from '@spinwatch/shared';
import { loadScheduledTasks } from '../db/queries/scheduledTasks';
import { loadJobs } from '../db/queries/middlewareJobs';
import { ScheduleMatcher, type Activity, type ScheduledMatchDTO } from './match';
import { JobMatcher } from './jobs';

// Read-time, not stored on the activity rows: the registry and the job feed both
// arrive after the activity they name, and a match stays derivable at any time.

export type Scheduled<T> = T & { scheduled: ScheduledMatchDTO | null };

export function annotate<T>(db: Database, rows: T[], toActivity: (row: T) => Activity | null): Scheduled<T>[] {
	const activities = rows.map(toActivity);
	let earliest = Infinity;
	let latest = -Infinity;
	for (const a of activities) {
		if (!a) continue;
		if (a.startedAt < earliest) earliest = a.startedAt;
		if (a.startedAt > latest) latest = a.startedAt;
	}
	if (earliest === Infinity) return rows.map(row => ({ ...row, scheduled: null }));
	const tasks = loadScheduledTasks(db, earliest);
	const schedules = new ScheduleMatcher(tasks);
	const jobs = new JobMatcher(loadJobs(db, earliest - 3600, latest), tasks, Math.floor(Date.now() / 1000));
	return rows.map((row, i) => {
		const activity = activities[i];
		if (!activity || schedules.empty) return { ...row, scheduled: null };
		// A run a caller started is not the schedule, even at the scheduled minute.
		if (!jobs.empty && jobs.startedByCaller(activity)) return { ...row, scheduled: null };
		return { ...row, scheduled: schedules.match(activity) };
	});
}

type SessionLike = {
	started_at: number;
	pool: string;
	dataset: string | null;
	process_name: string;
	raw_process?: string | null;
};

export const sessionActivity = (r: SessionLike): Activity => ({
	startedAt: r.started_at,
	pool: r.pool,
	dataset: r.dataset,
	process: r.process_name,
	rawProcess: r.raw_process ?? null,
	source: 'activity',
});

type SpanLike = { started_at: number; pool: string; kind: string };

export const spanActivity = (r: SpanLike): Activity => ({
	startedAt: r.started_at,
	pool: r.pool,
	dataset: null,
	process: null,
	rawProcess: null,
	source: 'maintenance',
	operation: r.kind,
});

export function annotateMaintenance<T extends SpanLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, spanActivity);
}

type AttributionLike = {
	first_event_at: number;
	pool: string | null;
	dataset: string | null;
	process_name: string;
	raw_process_name: string | null;
	source: string;
	is_primary?: number | boolean;
	relation?: string | null;
};

export const attributionActivity = (r: AttributionLike): Activity => ({
	startedAt: r.first_event_at,
	pool: r.pool ?? '',
	dataset: r.dataset,
	process: r.process_name,
	rawProcess: r.raw_process_name,
	source: r.source,
});

// The flush behind a verified or likely writer is its evidence, not a run of its
// own, so a snapshot or replication task cannot claim the wake through it.
export function annotateAttributions<T extends AttributionLike>(db: Database, rows: T[]): Scheduled<T>[] {
	const writer = rows.some(r => r.is_primary && isTxgWriterSource(r.source));
	return annotate(db, rows, r => (writer && r.relation === 'flush' ? null : attributionActivity(r)));
}

// A wake row carries its primary attribution inline under waker_* names.
type WakeLike = {
	possible_cause?: { schedule_only?: true };
	pool: string | null;
	waker_process: string | null;
	waker_raw_process: string | null;
	waker_dataset: string | null;
	waker_first_event_at: number | null;
	attribution_source: string | null;
};

export function annotateWakes<T extends WakeLike>(db: Database, rows: T[]): Scheduled<T>[] {
	return annotate(db, rows, r =>
		(!r.possible_cause || r.possible_cause.schedule_only) &&
		r.waker_process &&
		r.attribution_source &&
		r.waker_first_event_at !== null
			? {
					startedAt: r.waker_first_event_at,
					pool: r.pool ?? '',
					dataset: r.waker_dataset,
					process: r.waker_process,
					rawProcess: r.waker_raw_process,
					source: r.attribution_source,
				}
			: null,
	);
}
