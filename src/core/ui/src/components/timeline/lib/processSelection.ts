import { isMaintenanceBar } from '@spinwatch/shared';
import type { TimelineBar, TimelineMaintenanceEvent, TimelineProcessEvent } from '@spinwatch/shared';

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
		const identityIds = new Set(
			(datum as TimelineBar[]).map(bar => (isMaintenanceBar(bar) ? null : (bar as TimelineProcessEvent).identityId)),
		);
		if (identityIds.size !== 1) return null;
		return [...identityIds][0] ?? null;
	}
	const bar = datum as TimelineBar | null;
	if (!bar || isMaintenanceBar(bar)) return null;
	return (bar as TimelineProcessEvent).identityId ?? null;
}

// What a click on a process bar knows about the run itself (#171 follow-up).
// The bar already carries every figure, so the panel can lead with this run
// without a round trip; `identityFromDatum` supplies the id behind it and the
// all-time view is a second, deliberate step.
export interface SessionSpan {
	/** Sessions folded into the clicked bar: 1 for a plain bar, more for a cluster. */
	count: number;
	startedAt: number;
	/** null = at least one session in the bar is still open. */
	endedAt: number | null;
	activeSeconds: number;
	readCount: number;
	writeCount: number;
	wokeDisk: boolean;
	pool: string;
	/** Null when a cluster spans datasets — there is no one answer to give. */
	dataset: string | null;
}

// The span a click refers to, or null when the bar has no single subject. The
// resolution rule is identityFromDatum's, applied to the same bars: a cluster
// mixing identities (or holding maintenance) opens nothing, so a span for one
// would never be shown.
export function sessionFromDatum(datum: unknown): SessionSpan | null {
	if (identityFromDatum(datum) === null) return null;
	const bars = (Array.isArray(datum) ? datum : [datum]) as TimelineBar[];
	const sessions = bars.filter((b): b is TimelineProcessEvent => !isMaintenanceBar(b));
	if (sessions.length === 0) return null;

	const datasets = new Set(sessions.map(s => s.dataset));
	return {
		count: sessions.length,
		startedAt: Math.min(...sessions.map(s => s.startedAt)),
		endedAt: sessions.some(s => s.endedAt === null) ? null : Math.max(...sessions.map(s => s.endedAt as number)),
		activeSeconds: sessions.reduce((n, s) => n + s.activeSeconds, 0),
		readCount: sessions.reduce((n, s) => n + s.readCount, 0),
		writeCount: sessions.reduce((n, s) => n + s.writeCount, 0),
		wokeDisk: sessions.some(s => !!s.wokeDisk),
		pool: sessions[0].pool,
		dataset: datasets.size === 1 ? sessions[0].dataset : null,
	};
}
