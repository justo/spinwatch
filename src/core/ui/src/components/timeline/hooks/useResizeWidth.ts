import { useEffect, useState } from 'react';

// Tracks an element's content-box width via ResizeObserver — the panel feeds it
// to makeScale so tracks paint at the real pixel width. Returns the fallback
// until the first measurement, and stays at the fallback in environments without
// ResizeObserver (tests / SSR), so geometry is still deterministic there.
//
// A callback ref, not a RefObject: a virtualized panel unmounts and remounts the
// measured node, and an observer bound once at mount kept watching the detached one.
export function useResizeWidth<T extends HTMLElement = HTMLDivElement>(
	fallback = 860,
): [(node: T | null) => void, number] {
	const [node, setNode] = useState<T | null>(null);
	const [width, setWidth] = useState(fallback);

	useEffect(() => {
		if (!node || typeof ResizeObserver === 'undefined') return;
		const ro = new ResizeObserver(entries => {
			const w = entries[0]?.contentRect.width;
			if (w && w > 0) setWidth(w);
		});
		ro.observe(node);
		return () => ro.disconnect();
	}, [node]);

	return [setNode, width];
}
