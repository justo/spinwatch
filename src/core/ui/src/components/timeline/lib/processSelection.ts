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
