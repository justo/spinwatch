import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useStore } from '../store';
import type { DetailState } from '../store/identitySlice';

// Back and Forward move through the detail panel, not only the routes behind
// it: opening and closing it are history entries, so a phone's back gesture
// dismisses the panel. The selection rides in `location.state`, never the URL —
// a clicked instance's figures come off a timeline bar a fresh page load would
// not have.

// `depth` is the panel steps taken since the page under it: closing rewinds all
// of them at once, so the × lands where the panel was opened.
type Entry = DetailState & { depth: number };

const CLOSED: DetailState = { detail: null };

function readEntry(state: unknown): Entry | null {
	return (state as { swDetail?: Entry } | null)?.swDetail ?? null;
}

export function useDetailHistory(): void {
	const location = useLocation();
	const navigate = useNavigate();
	const detail = useStore(s => s.selectedDetail);
	const restoreDetail = useStore(s => s.restoreDetail);

	const entry = readEntry(location.state);
	const entryKey = JSON.stringify(entry ? ({ detail: entry.detail } as DetailState) : CLOSED);
	const currentKey = JSON.stringify({ detail } satisfies DetailState);

	// Comparing the two keys says the entry and the panel disagree; only the
	// location's own key says which of them moved, and so which one wins.
	const seen = useRef({ key: location.key, path: location.pathname });

	useEffect(() => {
		const moved = seen.current.key !== location.key;
		const pathChanged = seen.current.path !== location.pathname;
		seen.current = { key: location.key, path: location.pathname };

		// The panel describes something on the page that opened it, so leaving the
		// page dismisses it — unless the entry arrived at records one, which is
		// what going Back to the page it was opened from means.
		if (pathChanged) {
			restoreDetail(JSON.parse(entryKey) as DetailState);
			return;
		}
		if (entryKey === currentKey) return;
		if (moved) {
			restoreDetail(JSON.parse(entryKey) as DetailState);
			return;
		}
		if (detail === null && entry && entry.depth > 0) {
			navigate(-entry.depth);
			return;
		}
		const swDetail: Entry = { detail, depth: (entry?.depth ?? 0) + 1 };
		navigate(location.pathname + location.search, { state: { ...(location.state as object | null), swDetail } });
	}, [location, entry, entryKey, currentKey, detail, navigate, restoreDetail]);
}
