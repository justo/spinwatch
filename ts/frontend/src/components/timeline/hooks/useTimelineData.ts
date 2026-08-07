import { useEffect, useMemo } from 'react';
import type { Disk } from '../../../api';
import { useNow } from '../../../hooks/useNow';
import { useStore, selectView } from '../../../store';
import type { TimelineDriveRef } from '../../../store/timelineSlice';
import { presetWindow } from '../lib/timeWindow';

// Refresh cadence for the timeline. Matched to the web service's default poll
// interval — the server learns nothing about the drives faster than that, so a
// tighter tick would just re-fetch identical rows. Real transitions don't wait
// for it: the SSE `state` stream folds those into the history the moment they
// happen (see useSseConnection → applyLiveState).
const TICK_MS = 30_000;

// Trailing debounce on the load. A wheel-zoom commits a new window on every wheel
// event, so an unthrottled effect fires (and then aborts) a dozen batches for one
// gesture. Short enough to feel immediate, long enough that a gesture resolves to
// a single fetch.
const LOAD_DEBOUNCE_MS = 150;

// Page-level loader for the timeline panels (#13). Given the drives on a page and
// the group whose shared view drives their window, it loads every drive's history
// for the committed window and returns the clock the panels should render at.
//
// Two things this owns that the panels deliberately don't:
//
//  1. **One load, one commit.** All the drives go into a single batched store
//     action, so their bars repaint together instead of popping in one at a time
//     as N independent fetches resolved.
//  2. **One clock.** The returned `now` is the store's `dataAsOf` — the instant the
//     data on screen describes — not a free-running `Date.now()`. The tick below
//     drives the *fetch*; the marker moves when that fetch (or a live SSE event)
//     lands. That is what keeps the now-marker and the bars describing the same
//     moment instead of drifting apart between refreshes.
//
//     The tick is deliberately NOT handed to the loader as the "as of" instant.
//     Loads also fire on window changes (every pan and zoom), and on those the tick
//     still holds its old value — passing it froze the marker while the same commit
//     jumped the bars to live data. The loader stamps its own clock at commit time.
//
// Loading lives here — not in the panel — so the panels stay pure reads of the
// store: previews and tests seed history fixtures directly without a refetch
// overwriting them.
export function useTimelineData(drives: Disk[], group: string, activePreset = '24h'): number {
	const tick = useNow(TICK_MS);
	const load = useStore(s => s.loadTimelineWindow);
	const dataAsOf = useStore(s => s.dataAsOf);
	const vStart = useStore(s => selectView(group)(s)?.start);
	const vEnd = useStore(s => selectView(group)(s)?.end);

	const fallback = presetWindow(activePreset, tick);
	const start = vStart ?? fallback.start;
	// Always fetch through the current tick (not the view's end), so the loaded
	// segments stay fresh up to live time. This keeps new data flowing in WITHOUT
	// moving the view window — the panel paints whatever falls inside [vStart, vEnd],
	// so off-screen new segments simply don't show.
	const end = Math.max(vEnd ?? fallback.end, tick);

	// Identity of "what to load": the drive set + the window edges. Joining to a
	// string keeps the effect from refiring on array identity churn alone.
	const fingerprint = drives.map(d => `${d.id}:${d.serial ?? d.device}:${d.pool ?? ''}`).join(',');
	const refs = useMemo<TimelineDriveRef[]>(
		() => drives.map(d => ({ id: d.id, key: d.serial ?? d.device, pool: d.pool ?? null })),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[fingerprint],
	);

	useEffect(() => {
		const id = setTimeout(() => load(refs, { start, end }), LOAD_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [refs, start, end, tick, load]);

	return dataAsOf;
}
