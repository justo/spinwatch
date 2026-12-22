import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Disk } from '../../../api';
import { useNow } from '../../../hooks/useNow';
import { CORRECTION_SLACK_MS, useWakeCorrections } from '../../../hooks/useWakeCorrections';
import { useStore, selectView } from '../../../store';
import type { TimelineDriveRef } from '../../../store/timelineSlice';
import { presetWindow } from '../lib/timeWindow';

// Matched to the web service's default poll interval — the server learns nothing
// faster than that, so a tighter tick would re-fetch identical rows. Real
// transitions don't wait for it: the SSE `state` stream folds those in as they
// happen.
const TICK_MS = 30_000;

// A wheel-zoom commits a new window on every wheel event, so an unthrottled
// effect fires and aborts a dozen batches for one gesture.
const LOAD_DEBOUNCE_MS = 150;

// Page-level loader for the timeline panels (#13). Two things it owns that the
// panels deliberately don't:
//
//  1. One load, one commit — every drive goes into a single batched store action,
//     so their bars repaint together instead of popping in as N fetches resolve.
//  2. One clock — the returned instant is the store's `dataAsOf`, what the data on
//     screen describes, not a free-running Date.now(). The tick drives the
//     *fetch*; the marker moves when that fetch or a live SSE event lands, which
//     is what stops the marker and the bars describing different moments.
//     Handing the tick to the loader as its "as of" instant froze the marker on
//     pan and zoom (where the tick still holds its old value) while the same
//     commit jumped the bars to live data, so the loader stamps its own.
//
// Loading lives here rather than in the panel so the panels stay pure reads of
// the store: previews and tests seed fixtures without a refetch overwriting them.
export function useTimelineData(drives: Disk[], group: string, activePreset = '24h') {
	const tick = useNow(TICK_MS);
	const [attempt, setAttempt] = useState(0);
	const retry = useCallback(() => {
		useStore.getState().retryTimeline();
		setAttempt(n => n + 1);
	}, []);
	const error = useStore(s => s.timelineError);
	const stale = useStore(s => s.timelineStale);
	const pending = useStore(s => s.timelinePending);
	const annotationsStale = useStore(s => s.platterRefreshFailed || s.markerRefreshFailed || s.wakeRefreshFailed);
	const load = useStore(s => s.loadTimelineWindow);
	const advanceFollow = useStore(s => s.advanceFollow);
	const dataAsOf = useStore(s => s.dataAsOf);
	const viewStart = useStore(s => selectView(group)(s)?.start);
	const viewEnd = useStore(s => selectView(group)(s)?.end);
	const follow = useStore(s => selectView(group)(s)?.follow ?? false);

	const fallback = presetWindow(activePreset, tick);
	// Following, the fetch window is keyed off the tick alone. Keyed off the view it
	// would loop: a load moves `dataAsOf`, which slides the view, which refires the load.
	const span = viewStart != null && viewEnd != null ? viewEnd - viewStart : null;
	const start = follow && span != null ? tick - span : (viewStart ?? fallback.start);
	// The view, not everything from its start to now (#473): panned a month back,
	// fetching through now pulled a month of activity every tick. The loader holds
	// each drive's live tile on its own for the status readouts.
	const end = follow ? tick : (viewEnd ?? fallback.end);
	// What is on screen, which the platter lane's resolution follows (#402).
	const visStart = follow ? start : (viewStart ?? fallback.start);
	const visEnd = follow ? tick : (viewEnd ?? fallback.end);

	const refs = useDriveRefs(drives);

	const { revision } = useWakeCorrections(wake => {
		const at = wake.woken_at * 1000;
		return at >= start - CORRECTION_SLACK_MS && at <= end + CORRECTION_SLACK_MS && refs.some(r => r.pool === wake.pool);
	});

	useEffect(() => {
		const timer = setTimeout(() => load(refs, { start, end }, { start: visStart, end: visEnd }), LOAD_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [refs, start, end, visStart, visEnd, tick, load, attempt, revision]);

	// Keyed off `dataAsOf`, not a timer, so each step lands with the bars it belongs to.
	useEffect(() => {
		if (follow) advanceFollow(group, dataAsOf);
	}, [follow, group, dataAsOf, advanceFollow]);

	return {
		now: dataAsOf,
		error: refs.length > 0 && error,
		annotationsStale: refs.length > 0 && annotationsStale,
		stale,
		pending,
		retry,
	};
}

// The loader's view of each drive, stable across renders while the drives are.
export function useDriveRefs(drives: Disk[]): TimelineDriveRef[] {
	// Joined to a string so the effect does not refire on array identity churn.
	const fingerprint = drives
		.map(
			drive =>
				`${drive.id}:${drive.serial ?? drive.device}:${drive.pool ?? ''}:${drive.present === false ? drive.last_seen_at : ''}`,
		)
		.join(',');
	const refs = useMemo<TimelineDriveRef[]>(
		() =>
			drives.map(drive => ({
				id: drive.id,
				key: drive.serial ?? drive.device,
				pool: drive.pool ?? null,
				absentSince:
					drive.present === false && typeof drive.last_seen_at === 'number' ? drive.last_seen_at * 1000 : null,
			})),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[fingerprint],
	);
	return refs;
}
