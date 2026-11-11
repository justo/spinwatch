import { useEffect, useId, useMemo } from 'react';
import type { Disk } from '../../../api';
import { useStore } from '../../../store';
import type { StateSeries } from '../lib/stateSeries';
import { useDriveRefs } from './useTimelineData';

// Each drive's power history over a range of the caller's own (#467), read from
// the tile cache rather than whatever window the page loader holds. The loader's
// tick keeps the range's live tiles fresh.
export function useSeries(drives: Disk[], start: number, end: number): StateSeries[] {
	const owner = useId();
	const refs = useDriveRefs(drives);
	const watch = useStore(s => s.watchSeries);
	const unwatch = useStore(s => s.unwatchSeries);
	const read = useStore(s => s.readSeries);
	const version = useStore(s => s.tileVersion);

	useEffect(() => watch(owner, refs, { start, end }), [watch, owner, refs, start, end]);
	useEffect(() => () => unwatch(owner), [unwatch, owner]);

	// `version` is the cache's change signal: the read itself is not reactive.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	return useMemo(() => read(refs, { start, end }), [read, refs, start, end, version]);
}
