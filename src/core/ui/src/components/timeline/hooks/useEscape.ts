import { useEffect, useRef } from 'react';

/** Calls `onEscape` on an Escape keypress while `active`. */
export function useEscape(active: boolean, onEscape: () => void): void {
	const cb = useRef(onEscape);
	useEffect(() => {
		cb.current = onEscape;
	});
	useEffect(() => {
		if (!active) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') cb.current();
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, [active]);
}
