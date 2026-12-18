import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useStore } from '../store';
import type { DetailState } from '../store/identitySlice';

// Opening and closing the panel are history entries, so Back dismisses it. The
// selection rides in `location.state`: a clicked event's figures come off a
// bar a fresh page load would not have, so a URL could not carry it.

// Panel steps since the page under them; closing rewinds all of them at once.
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

	// The keys say the two disagree; location.key says which moved, so which wins.
	const seen = useRef({ key: location.key, path: location.pathname });

	useEffect(() => {
		const moved = seen.current.key !== location.key;
		const pathChanged = seen.current.path !== location.pathname;
		seen.current = { key: location.key, path: location.pathname };

		// Leaving the page dismisses it; arriving at an entry that records one
		// (Back from the page it linked to) restores it.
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
		// A correction rewrites this step, so Back never returns to the superseded version.
		const replace = !!detail?.correction && !!entry;
		const swDetail: Entry = { detail, depth: replace ? entry.depth : (entry?.depth ?? 0) + 1 };
		navigate(location.pathname + location.search, {
			replace,
			state: { ...(location.state as object | null), swDetail },
		});
	}, [location, entry, entryKey, currentKey, detail, navigate, restoreDetail]);
}
