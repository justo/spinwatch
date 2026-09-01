import { useSyncExternalStore } from 'react';

// useSyncExternalStore, not useState+useEffect: the first paint reads the real
// match rather than a default that flips a frame later.
export function useMediaQuery(query: string): boolean {
	return useSyncExternalStore(
		onChange => {
			const mql = window.matchMedia(query);
			mql.addEventListener('change', onChange);
			return () => mql.removeEventListener('change', onChange);
		},
		() => window.matchMedia(query).matches,
		() => false, // server/prerender: assume the desktop shell
	);
}

/** The width at which the sidebar becomes an off-canvas drawer (index.css). */
export const NAV_DRAWER_QUERY = '(max-width: 768px)';
