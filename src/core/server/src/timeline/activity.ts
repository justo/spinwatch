import type { PendingWake } from '../poller/loop/wakeProgress';
import type { Database } from 'bun:sqlite';
import { queryIoSessions, queryWakeOnlyAttributions, type WakeOnlyRow } from '../db/queries/timeline';
import type { IoSessionRow } from '../db';
import { queryMaintenanceSpans, type MaintenanceSpan } from '../poller/maintenance';
import { annotate, attributionActivity, sessionActivity, spanActivity, type Scheduled } from '../schedules/annotate';

type Item =
	| ({ type: 'session'; wake_pending?: ReturnType<PendingWake> } & IoSessionRow)
	| ({ type: 'maintenance' } & MaintenanceSpan)
	| ({ type: 'wake' } & WakeOnlyRow);

export type ActivityItem = Scheduled<Item>;

const startOf = (item: Item): number => (item.type === 'wake' ? item.first_event_at : item.started_at);

function toActivity(item: Item) {
	if (item.type === 'session') return sessionActivity(item);
	if (item.type === 'maintenance') return spanActivity(item);
	return item.possible_cause && !item.possible_cause.schedule_only ? null : attributionActivity(item);
}

// Everything the timeline's activity lane draws for [from, to], oldest first.
// Annotated in one pass, so the schedule registry and job feed load once.
export function queryActivity(
	db: Database,
	opts: { pool?: string | null; from: number; to: number },
	pendingWake?: PendingWake,
): ActivityItem[] {
	const items: Item[] = [
		...queryMaintenanceSpans(db, opts).map(r => ({ type: 'maintenance' as const, ...r })),
		...queryIoSessions(db, opts).map(r => ({ type: 'session' as const, ...r, wake_pending: pendingWake?.(r) })),
		...queryWakeOnlyAttributions(db, opts).map(r => ({ type: 'wake' as const, ...r })),
	].sort((a, b) => startOf(a) - startOf(b));
	return annotate(db, items, toActivity);
}
