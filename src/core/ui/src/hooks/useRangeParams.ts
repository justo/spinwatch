import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { type DriveRange, parsePowerWindow, presetRange, RANGE_PARAMS, windowRange } from '../components/drives/range';
import { useBrowserPref } from './useBrowserPref';

const DEFAULT_RANGE = { power: 'day', processes: 'all', events: 'all' } as const satisfies Record<string, DriveRange>;

export function dateSearch(search: URLSearchParams, from: string, to: string): URLSearchParams {
	const next = new URLSearchParams(search);
	next.delete('range');
	next.set('from', from);
	next.set('to', to);
	return next;
}

// The time range a page keeps in its URL: `range` for a preset, `from`/`to` for dates.
// A URL with neither means the preset last picked on that page in this browser. Dates are
// never remembered: they would reopen the page on an ever older window.
export function useRangeParams(page: keyof typeof DEFAULT_RANGE, nowSec: number) {
	const [search, setSearch] = useSearchParams();
	const [remembered, remember] = useBrowserPref(`range:${page}`, raw =>
		presetRange(typeof raw === 'string' ? raw : null, DEFAULT_RANGE[page]),
	);
	const fromDate = search.get('from');
	const toDate = search.get('to');
	const fixed = useMemo(
		() => (fromDate === null || toDate === null ? undefined : (parsePowerWindow(fromDate, toDate) ?? undefined)),
		[fromDate, toDate],
	);
	const hasDates = fromDate !== null || toDate !== null;
	const range = fixed ? windowRange(fixed) : presetRange(search.get('range'), remembered);
	const invalidDates = hasDates && (!fixed || fixed.from >= nowSec);
	const rangeKey = hasDates ? JSON.stringify([fromDate, toDate, invalidDates]) : range;

	const apply = (next: URLSearchParams) => {
		if (next.toString() !== search.toString()) setSearch(next);
	};
	const setRange = (r: DriveRange) => {
		remember(r);
		if (!hasDates && r === range) return;
		// Back must return to the range this entry showed, not to the one remembered now.
		if (!hasDates && !search.has('range')) {
			const shown = new URLSearchParams(search);
			shown.set('range', RANGE_PARAMS[range]);
			setSearch(shown, { replace: true });
		}
		const next = new URLSearchParams(search);
		next.delete('from');
		next.delete('to');
		next.set('range', RANGE_PARAMS[r]);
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
