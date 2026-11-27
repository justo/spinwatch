// Cause and effect across sources: a txg flush is how a write reaches the disk,
// so a writer seen on the flushing pool is the cause and the flush its mechanism.

import type { WakeAttribution } from '../../../db';
import { SNAPSHOT_OP_LABEL } from '../causes/snapshot';
import { TXG_METADATA_LABEL } from '../causes/txg';

const SNAPSHOT_LABELS = new Set<string>(Object.values(SNAPSHOT_OP_LABEL));

// A file write dirties data, so it explains only a data flush; a snapshot's sync
// task writes metadata with ndirty 0, so only a metadata one (#542).
// The dataset must resolve, or a boot-pool write would claim this pool's flush.
function writesTo(a: WakeAttribution, flush: WakeAttribution): boolean {
	const source = a.source ?? 'file';
	const metadata = flush.process_name === TXG_METADATA_LABEL;
	const writes = metadata
		? source === 'zfs' && SNAPSHOT_LABELS.has(a.process_name)
		: source === 'file' && a.write_count > 0;
	return writes && a.dataset?.split('/')[0] === flush.pool;
}

// txg row index → the writers it may have committed. A txg's time is a probe
// sample taken after the commit, so only a writer active by the first one can be
// in the flush that found the disk asleep.
// UNVALIDATED(#283): an unseen writer sharing that flush is blamed on the seen one.
export function flushExplainers(attrs: WakeAttribution[]): Map<number, number[]> {
	const out = new Map<number, number[]>();
	attrs.forEach((t, ti) => {
		if (t.source !== 'txg' || !t.pool) return;
		const writers = attrs.flatMap((w, wi) => (writesTo(w, t) && w.first_event_at <= t.first_event_at ? [wi] : []));
		if (writers.length > 0) out.set(ti, writers);
	});
	return out;
}
