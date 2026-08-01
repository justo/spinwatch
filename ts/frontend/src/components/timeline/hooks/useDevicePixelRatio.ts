import { useEffect, useState } from 'react';

// The current devicePixelRatio, re-read when it changes — dragging the window to a
// monitor with a different scale factor, or zooming the browser, both change it.
//
// Tracks are rasterized on the device grid (see PowerStateTrack): a band boundary
// that lands mid-device-pixel gets antialiased into a blend of its two neighbours,
// which reads as a hairline seam between bands. Knowing the ratio lets geometry
// snap to whole device pixels so boundaries stay crisp at any scale factor.
export function useDevicePixelRatio(): number {
	const [dpr, setDpr] = useState(() => (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1));

	useEffect(() => {
		if (typeof window === 'undefined' || !window.matchMedia) return;
		// There is no devicePixelRatio change event; the idiom is a media query bound
		// to the *current* ratio, which stops matching the moment it changes.
		const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		const onChange = () => setDpr(window.devicePixelRatio || 1);
		mq.addEventListener('change', onChange);
		return () => mq.removeEventListener('change', onChange);
	}, [dpr]);

	return dpr;
}
