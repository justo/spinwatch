import { type BarCountUnit, barCountUnit, isCauseBar, isMaintenanceBar, isProcessBar } from '@spinwatch/shared';
import type {
	ScheduledMatch,
	TimelineBar,
	TimelineCauseEvent,
	TimelineMaintenanceEvent,
	TimelineProcessEvent,
} from '@spinwatch/shared';

// The maintenance span a click refers to, or null when it was not one.
//
// A maintenance bar has no identity to fetch, so it cannot travel through
// identityFromDatum — but it has plenty to say, and leaving the bar inert was
// the worse answer (#210). A cluster mixing maintenance with anything else has
// no single subject and resolves to null, exactly as a mixed identity cluster
// does.
export function maintenanceFromDatum(datum: unknown): TimelineMaintenanceEvent | null {
	const bar = Array.isArray(datum)
		? datum.length === 1
			? (datum[0] as TimelineBar)
			: null
		: (datum as TimelineBar | null);
	if (!bar) return null;
	return isMaintenanceBar(bar) ? bar : null;
}

// The cause a click refers to: every bar in it the same process-less cause.
export interface CauseSpan {
	source: TimelineCauseEvent['source'];
	name: string;
	pool: string;
	count: number;
	startedAt: number;
	endedAt: number | null;
	/** Only for a single bar — a cluster's are many. */
	detail: string | null;
	confidence: TimelineCauseEvent['confidence'] | null;
	contextOnly?: boolean;
	possibleCause?: TimelineCauseEvent['possibleCause'];
	/** Only when every bar in it started on the same scheduled task (#236). */
	scheduled?: ScheduledMatch;
	wakeEventIds?: number[];
}

export function causeFromDatum(datum: unknown): CauseSpan | null {
	const bars = (Array.isArray(datum) ? datum : [datum]) as (TimelineBar | null)[];
	const causes = bars.filter((b): b is TimelineCauseEvent => !!b && isCauseBar(b));
	const first = causes[0];
	if (!first || causes.length !== bars.length) return null;
	if (causes.some(c => c.source !== first.source || c.name !== first.name)) return null;
	const single = causes.length === 1;
	const task = first.scheduled;
	const scheduled = task && causes.every(c => c.scheduled?.taskId === task.taskId) ? task : undefined;
	return {
		source: first.source,
		name: first.name,
		pool: first.pool,
		count: causes.length,
		startedAt: Math.min(...causes.map(c => c.startedAt)),
		endedAt: Math.max(...causes.map(c => c.endedAt ?? c.startedAt)),
		detail: single ? first.detail : null,
		confidence: single ? first.confidence : null,
		contextOnly: causes.every(c => c.possibleCause && c.source !== 'txg') || undefined,
		possibleCause: single ? first.possibleCause : null,
		scheduled,
		wakeEventIds: wakeEventIds(causes),
	};
}

// Which identity a click on the process track refers to (#171). A track click
// hands over its own datum: one session for a plain bar, or the whole list for a
// cluster — the merged bar the layout produces when several runs sit too close
// together to tell apart.
//
// A cluster only resolves when every session belongs to the same identity, the
// common shape (one chatty process, sampled repeatedly). One spanning several
// has no single right answer, and picking the largest would open a panel about a
// process the user did not point at — so it returns null, the bar stays inert,
// and the tooltip's per-process breakdown plus zooming in remain the way
// through. Null is also the answer for a session recorded before identities
// existed (#78): those bars render, they simply have no depth to open.
export function identityFromDatum(datum: unknown): number | null {
	if (Array.isArray(datum)) {
		const identityIds = new Set((datum as TimelineBar[]).map(bar => (isProcessBar(bar) ? bar.identityId : null)));
		if (identityIds.size !== 1) return null;
		return [...identityIds][0] ?? null;
	}
	const bar = datum as TimelineBar | null;
	if (!bar || !isProcessBar(bar)) return null;
	return bar.identityId ?? null;
}

// Counts are on the bar. The panel can request power history for one real session.
export interface SessionSpan {
	scheduled?: ScheduledMatch;
	sessionId?: number;
	/** Actual session bars in a cluster. Standalone wake bars use wakeEventIds. */
	clusterSessionIds?: number[];
	/** Sessions folded into the bar: 1 for a plain one, more for a cluster. */
	count: number;
	startedAt: number;
	/** The last I/O seen in the bar. */
	endedAt: number;
	/** At least one session in the bar can still grow. */
	open: boolean;
	/** Sum of per-session estimates; simultaneous activity on different datasets overlaps. */
	activeSeconds: number;
	/** What readCount and writeCount count; null when no bar in the span has calls. */
	countUnit: 'calls' | null;
	/** False when only likely-writer bars supplied the counts: they count write calls and never reads. */
	readsCounted: boolean;
	readCount: number;
	writeCount: number;
	/** eBPF reads that missed ARC, kept apart from logical reads. */
	missCount: number;
	/** A verified writer's TXG commit-hook hits, kept apart from file writes. */
	commitCount: number;
	wokeDisk: boolean;
	wakePending?: TimelineProcessEvent['wakePending'];
	pool: string;
	/** Null when a cluster spans datasets — there is no one answer to give. */
	dataset: string | null;
	/** The wakes this bar carries: how a live correction finds it again. */
	wakeEventIds?: number[];
	/** Evidence from both standalone wakes and sessions in the selected bar. */
	wakeEvidence?: { via: string; detail: string | null; confidence: string; likely: boolean }[];
}

const WAKE_VIA: Partial<Record<string, string>> = {
	txg_writer: 'write',
	txg_candidate: 'write',
	disk_read: 'read',
};

// Null wherever identityFromDatum is: a bar that opens no panel has no run to
// show.
export function sessionFromDatum(datum: unknown): SessionSpan | null {
	if (identityFromDatum(datum) === null) return null;
	const bars = (Array.isArray(datum) ? datum : [datum]) as TimelineBar[];
	return spanOf(bars.filter(isProcessBar));
}

// One name can cover several identities, such as an app's container before and after an update.
export function groupFromDatum(datum: unknown): { name: string; session: SessionSpan } | null {
	if (!Array.isArray(datum) || identityFromDatum(datum) !== null) return null;
	const sessions = (datum as TimelineBar[]).filter(isProcessBar);
	const name = sessions[0]?.process;
	if (!name || sessions.length !== datum.length || sessions.some(s => s.process !== name)) return null;
	return sessions.some(s => s.identityId !== null) ? { name, session: spanOf(sessions) } : null;
}

/** Whether a click on this datum has a detail view to open. */
export const opensDetail = (datum: unknown): boolean =>
	!!(maintenanceFromDatum(datum) || causeFromDatum(datum) || groupFromDatum(datum)) ||
	identityFromDatum(datum) !== null;

function spanOf(sessions: TimelineProcessEvent[]): SessionSpan {
	const datasets = new Set(sessions.map(s => s.dataset));
	const wokeDisk = sessions.some(s => s.wokeDisk);
	return {
		sessionId: sessions.length === 1 && !sessions[0].fromWake ? sessions[0].id : undefined,
		clusterSessionIds: sessions.length > 1 ? sessions.filter(s => !s.fromWake).map(s => s.id) : undefined,
		count: sessions.length,
		startedAt: Math.min(...sessions.map(s => s.startedAt)),
		endedAt: Math.max(...sessions.map(s => s.endedAt)),
		open: sessions.some(s => s.open),
		activeSeconds: sessions.reduce((n, s) => n + s.activeSeconds, 0),
		...spanCounts(sessions),
		wokeDisk,
		wakePending: wokeDisk ? undefined : sessions.find(s => s.wakePending)?.wakePending,
		pool: sessions[0].pool,
		dataset: datasets.size === 1 ? sessions[0].dataset : null,
		wakeEvidence: wakeEvidence(sessions),
		wakeEventIds: wakeEventIds(sessions),
		scheduled: sessions.length === 1 ? (sessions[0].scheduled ?? undefined) : undefined,
	};
}

function wakeEventIds(bars: { wakeEventIds?: number[] }[]): number[] | undefined {
	const ids = [...new Set(bars.flatMap(b => b.wakeEventIds ?? []))];
	return ids.length > 0 ? ids : undefined;
}

function spanCounts(sessions: TimelineProcessEvent[]) {
	const units = new Set<BarCountUnit>();
	const counts = { readCount: 0, writeCount: 0, missCount: 0, commitCount: 0 };
	for (const s of sessions) {
		const unit = barCountUnit(s);
		units.add(unit);
		if (unit === 'read_misses') counts.missCount += s.readCount;
		else if (unit === 'txg_commits') counts.commitCount += s.writeCount;
		else {
			counts.missCount += s.wakeReadMissCount ?? 0;
			counts.readCount += s.readCount;
			counts.writeCount += s.writeCount;
		}
	}
	const calls = units.has('calls') || units.has('write_calls');
	return { countUnit: calls ? ('calls' as const) : null, readsCounted: units.has('calls'), ...counts };
}

function wakeEvidence(sessions: TimelineProcessEvent[]): SessionSpan['wakeEvidence'] {
	const seen = new Set<string>();
	const result: NonNullable<SessionSpan['wakeEvidence']> = [];
	for (const session of sessions) {
		for (const { source, detail, confidence } of session.wakeEvidence ?? []) {
			const via = WAKE_VIA[source];
			const key = JSON.stringify([source, detail, confidence]);
			if (!via || seen.has(key)) continue;
			seen.add(key);
			result.push({ via, detail, confidence, likely: source === 'txg_candidate' });
		}
	}
	return result;
}
