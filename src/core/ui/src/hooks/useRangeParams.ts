import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { type DriveRange, parsePowerWindow, presetRange, RANGE_PARAMS, windowRange } from '../components/drives/range';

export function dateSearch(search: URLSearchParams, from: string, to: string): URLSearchParams {
	const next = new URLSearchParams(search);
	next.delete('range');
	next.set('from', from);
	next.set('to', to);
	return next;
}

// The time range a page keeps in its URL: `range` for a preset, `from`/`to` for dates.
// The fallback preset is the one an unadorned URL means, so it is never written.
export function useRangeParams(fallback: DriveRange, nowSec: number) {
	const [search, setSearch] = useSearchParams();
	const fromDate = search.get('from');
	const toDate = search.get('to');
	const fixed = useMemo(
		() => (fromDate === null || toDate === null ? undefined : (parsePowerWindow(fromDate, toDate) ?? undefined)),
		[fromDate, toDate],
	);
	const hasDates = fromDate !== null || toDate !== null;
	const range = fixed ? windowRange(fixed) : presetRange(search.get('range'), fallback);
	const invalidDates = hasDates && (!fixed || fixed.from >= nowSec);
	const rangeKey = hasDates ? JSON.stringify([fromDate, toDate, invalidDates]) : range;

	const apply = (next: URLSearchParams) => {
		if (next.toString() !== search.toString()) setSearch(next);
	};
	const setRange = (r: DriveRange) => {
		const next = new URLSearchParams(search);
		next.delete('from');
		next.delete('to');
		if (r === fallback) next.delete('range');
		else next.set('range', RANGE_PARAMS[r]);
		apply(next);
	};
	const setDates = (from: string, to: string) => apply(dateSearch(search, from, to));

	return {
		search,
		setSearch,
		fixed,
		hasDates,
		range,
		invalidDates,
		rangeKey,
		nowSec,
		setRange,
		setDates,
	};
}

export type RangeParams = ReturnType<typeof useRangeParams>;
