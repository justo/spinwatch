// Cause and effect across sources: a txg flush is how a write reaches the disk,
// so a writer seen on the flushing pool is the cause and the flush its mechanism.

import type { WakeAttribution } from '../../../db';
import { TXG_METADATA_LABEL } from '../causes/txg';

const TXG_SAMPLE_SECONDS = 5;

function observedNearMetadataFlush(at: number, flush: WakeAttribution): boolean {
	return at <= flush.first_event_at && flush.first_event_at - at <= TXG_SAMPLE_SECONDS;
}

// A file write explains a data flush, a ZFS operation a metadata one (#542).
// A file's dataset must resolve, or a boot-pool write would claim this pool's flush.
function writesTo(a: WakeAttribution, flush: WakeAttribution): boolean {
	const source = a.source ?? 'file';
	if (flush.process_name === TXG_METADATA_LABEL) {
		return (
			source === 'zfs' &&
			(a.dataset ?? a.pool)?.split('/')[0] === flush.pool &&
			// A later sample outside the next poll can be a different operation's flush.
			flush.last_event_at - flush.first_event_at <= TXG_SAMPLE_SECONDS &&
			(observedNearMetadataFlush(a.first_event_at, flush) || observedNearMetadataFlush(a.last_event_at, flush))
		);
	}
	return (
		source === 'file' &&
		a.write_count > 0 &&
		a.dataset?.split('/')[0] === flush.pool &&
		a.first_event_at <= flush.first_event_at
	);
}

// txg row index → the writers it may have committed. A txg's time is a probe
// sample taken after the commit, so only a writer active by the first one can be
// in the flush that found the disk asleep.
// UNVALIDATED(#283): an unseen writer sharing that flush is blamed on the seen one.
export function flushExplainers(attrs: WakeAttribution[]): Map<number, number[]> {
	const out = new Map<number, number[]>();
	attrs.forEach((t, ti) => {
		if (t.source !== 'txg' || !t.pool) return;
		const writers = attrs.flatMap((w, wi) => (writesTo(w, t) ? [wi] : []));
		if (writers.length > 0) out.set(ti, writers);
	});
	return out;
}
