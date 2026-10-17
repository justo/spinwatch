import type { Database } from 'bun:sqlite';
import { queryIoSessions, queryWakeOnlyAttributions, type WakeOnlyRow } from '../db/queries/timeline';
import type { IoSessionRow } from '../db';
import { queryMaintenanceSpans, type MaintenanceSpan } from '../poller/maintenance';
import { annotateAttributions, annotateMaintenance, annotateSessions } from '../schedules/annotate';
import type { ScheduledMatchDTO } from '../schedules/match';

type Scheduled = { scheduled: ScheduledMatchDTO | null };

export type ActivityItem =
	| ({ type: 'session' } & IoSessionRow & Scheduled)
	| ({ type: 'maintenance' } & MaintenanceSpan & Scheduled)
	| ({ type: 'wake' } & WakeOnlyRow & Scheduled);

const startOf = (item: ActivityItem): number => (item.type === 'wake' ? item.first_event_at : item.started_at);

// Everything the timeline's activity lane draws for [from, to], oldest first.
export function queryActivity(db: Database, opts: { pool?: string | null; from: number; to: number }): ActivityItem[] {
	const sessions = annotateSessions(db, queryIoSessions(db, opts)).map(r => ({ type: 'session' as const, ...r }));
	const spans = annotateMaintenance(db, queryMaintenanceSpans(db, opts)).map(r => ({
		type: 'maintenance' as const,
		...r,
	}));
	const wakes = annotateAttributions(db, queryWakeOnlyAttributions(db, opts)).map(r => ({
		type: 'wake' as const,
		...r,
	}));
	return [...spans, ...sessions, ...wakes].sort((a, b) => startOf(a) - startOf(b));
}
