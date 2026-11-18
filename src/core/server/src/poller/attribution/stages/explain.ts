// Cause and effect across sources: a txg flush is how a write reaches the disk,
// so a writer seen on the flushing pool is the cause and the flush its mechanism.

import type { WakeAttribution } from '../../../db';
import { SNAPSHOT_OP_LABEL } from '../causes/snapshot';

const SNAPSHOT_LABELS = new Set<string>(Object.values(SNAPSHOT_OP_LABEL));

// The dataset must resolve: with no mount table every file row is unplaced, and
// a boot-pool write would then claim the woken pool's flush (#298).
function writesTo(a: WakeAttribution, pool: string): boolean {
	if (!a.dataset || a.dataset.split('/')[0] !== pool) return false;
	if ((a.source ?? 'file') === 'file') return a.write_count > 0;
	return a.source === 'zfs' && SNAPSHOT_LABELS.has(a.process_name);
}

// txg row index → the writers it may have committed. A txg's time is a probe
// sample taken after the commit, so only a writer active by the first one can be
// in the flush that found the disk asleep.
// UNVALIDATED(#283): an unseen writer sharing that flush is blamed on the seen one.
export function flushExplainers(attrs: WakeAttribution[]): Map<number, number[]> {
	const out = new Map<number, number[]>();
	attrs.forEach((t, ti) => {
		if (t.source !== 'txg' || !t.pool) return;
		const writers = attrs.flatMap((w, wi) =>
			writesTo(w, t.pool!) && w.first_event_at <= t.first_event_at ? [wi] : [],
		);
		if (writers.length > 0) out.set(ti, writers);
	});
	return out;
}
