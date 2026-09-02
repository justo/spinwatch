import { useCallback, useSyncExternalStore } from 'react';

// useSyncExternalStore, not useState+useEffect: the first paint reads the real
// match rather than a default that flips a frame later.
export function useMediaQuery(query: string): boolean {
	// Memoised on the query: an inline subscribe would be a new identity every
	// render, and useSyncExternalStore tears down and re-adds the listener
	// whenever that changes.
	const subscribe = useCallback(
		(onChange: () => void) => {
			const mql = window.matchMedia(query);
			mql.addEventListener('change', onChange);
			return () => mql.removeEventListener('change', onChange);
		},
		[query],
	);
	const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query]);

	return useSyncExternalStore(subscribe, getSnapshot, () => false); // server/prerender: assume the desktop shell
}

/** The width at which the sidebar becomes an off-canvas drawer (index.css). */
export const NAV_DRAWER_QUERY = '(max-width: 768px)';
