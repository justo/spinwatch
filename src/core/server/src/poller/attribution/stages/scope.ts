// Stage 2 — scope. Drops events that cannot have woken the pool being
// attributed: fanotify watches every monitored pool at once, so one pool's
// query returns every other pool's traffic too.

import type { EnrichedEvent, PipelineContext } from '../pipeline';

export function poolOf(dataset: string | null): string | null {
	if (!dataset) return null;
	return dataset.split('/')[0] || null;
}

// Must run before `group`, which keeps only the first dataset per identity — an
// identity touching two pools would collapse into one group wearing whichever
// arrived first.
export function scope(events: EnrichedEvent[], ctx: PipelineContext): EnrichedEvent[] {
	if (!ctx.pool) return events;
	// No mount table means every path is unresolved; treating that as "not this
	// pool" would disable file attribution outright, so it filters nothing.
	if (!ctx.mountTable || Object.keys(ctx.mountTable).length === 0) return events;
	// With a table, an unresolved path is outside every ZFS mount and cannot
	// have woken a ZFS pool — dropped here, unlike in the no-table case.
	return events.filter(e => poolOf(e.dataset) === ctx.pool);
}
