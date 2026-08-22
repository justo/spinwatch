import { isMaintenanceBar } from '@spinwatch/shared';
import type { TimelineBar, TimelineMaintenanceEvent, TimelineProcessEvent } from '@spinwatch/shared';

// Which identity a click on the process track refers to (#171).
//
// A track click hands over its own datum: one session for a plain bar, or the
// whole list for a cluster — the merged bar the layout produces when several
// runs sit too close together to tell apart.
//
// A cluster only resolves when every session in it belongs to the same identity,
// which is the common shape (one chatty process, sampled repeatedly). A cluster
// spanning several identities has no single right answer, and picking the
// largest would open a panel about a process the user did not point at; that
// case returns null and the bar stays inert, with the tooltip's per-process
// breakdown still available and zooming in the way to a specific bar.
//
// Null is also the answer for a session with no identity at all — one recorded
// before identities existed (#78). Those bars still render; they simply have no
// depth to open.
// The maintenance span a click refers to, or null when the click was not one.
//
// A maintenance bar has no identity to fetch, so it cannot travel through
// identityFromDatum — but it has plenty to say, and leaving the bar inert was
// the worse answer (#210). A cluster mixing maintenance with anything else has
// no single subject and resolves to null, exactly as a mixed identity cluster
// does.
export function maintenanceFromDatum(datum: unknown): TimelineMaintenanceEvent | null {
	const one = Array.isArray(datum)
		? datum.length === 1
			? (datum[0] as TimelineBar)
			: null
		: (datum as TimelineBar | null);
	if (!one) return null;
	return isMaintenanceBar(one) ? one : null;
}

export function identityFromDatum(datum: unknown): number | null {
	if (Array.isArray(datum)) {
		const ids = new Set(
			(datum as TimelineBar[]).map(d => (isMaintenanceBar(d) ? null : (d as TimelineProcessEvent).identityId)),
		);
		if (ids.size !== 1) return null;
		return [...ids][0] ?? null;
	}
	const one = datum as TimelineBar | null;
	if (!one || isMaintenanceBar(one)) return null;
	return (one as TimelineProcessEvent).identityId ?? null;
}
