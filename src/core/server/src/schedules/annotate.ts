import type { Database } from 'bun:sqlite';
import { loadScheduledTasks } from '../db/queries/scheduledTasks';
import { ScheduleMatcher, type Activity, type ScheduledMatchDTO } from './match';

// Read-time, not stored on the activity rows: the registry arrives after the
// activity it names, and a match stays derivable from the two at any time.

type Scheduled<T> = T & { scheduled: ScheduledMatchDTO | null };

function annotate<T>(db: Database, rows: T[], toActivity: (row: T) => Activity | null): Scheduled<T>[] {
	const activities = rows.map(toActivity);
	let earliest = Infinity;
	for (const a of activities) if (a && a.startedAt < earliest) earliest = a.startedAt;
	if (earliest === Infinity) return rows.map(row => ({ ...row, scheduled: null }));
	const matcher = new ScheduleMatcher(loadScheduledTasks(db, earliest));
	return rows.map((row, i) => {
		const activity = activities[i];
		return { ...row, scheduled: activity && !matcher.empty ? matcher.match(activity) : null };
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
