import { useEffect, useRef, useState } from 'react';
import type { WakeEvent } from '../api';
import { useStore } from '../store';

export const CORRECTION_DEBOUNCE_MS = 150;

// How far outside a window a wake can be and still change what is drawn in it.
export const CORRECTION_SLACK_MS = 5 * 60_000;

/**
 * `revision` advances once per burst of live corrections that `affects` this view. It subscribes to the
 * store rather than selecting from it, so two corrections in one commit both count.
 */
export function useWakeCorrections(affects: (wake: WakeEvent) => boolean) {
	const [state, setState] = useState<{ revision: number; wakes: WakeEvent[] }>({ revision: 0, wakes: [] });
	const latest = useRef(affects);
	useEffect(() => {
		latest.current = affects;
	});
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let wakes: WakeEvent[] = [];
		const unsubscribe = useStore.subscribe((s, prev) => {
			const wake = s.latestWakeEvent;
			if (wake === prev.latestWakeEvent || !wake?.attribution_updated || !latest.current(wake)) return;
			wakes.push(wake);
			timer ??= setTimeout(() => {
				const batch = wakes;
				wakes = [];
				timer = undefined;
				setState(p => ({ revision: p.revision + 1, wakes: batch }));
			}, CORRECTION_DEBOUNCE_MS);
		});
		return () => {
			unsubscribe();
			clearTimeout(timer);
		};
	}, []);
	return state;
}
