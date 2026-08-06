import type { TimelineProcessEvent } from '@spinwatch/shared';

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
export function identityFromDatum(datum: unknown): number | null {
	if (Array.isArray(datum)) {
		const ids = new Set((datum as TimelineProcessEvent[]).map(d => d.identityId));
		if (ids.size !== 1) return null;
		return [...ids][0] ?? null;
	}
	const one = datum as TimelineProcessEvent | null;
	return one?.identityId ?? null;
}
