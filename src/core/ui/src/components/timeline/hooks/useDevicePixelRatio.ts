import { useEffect, useState } from 'react';

// Re-read on change: moving the window to a monitor with a different scale
// factor and zooming the browser both alter it.
//
// Tracks rasterize on the device grid (see PowerStateTrack), where a band
// boundary landing mid-device-pixel antialiases into a blend of its neighbours
// and reads as a hairline seam. Knowing the ratio lets geometry snap to whole
// device pixels so boundaries stay crisp at any scale factor.
export function useDevicePixelRatio(): number {
	const [dpr, setDpr] = useState(() => (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1));

	useEffect(() => {
		if (typeof window === 'undefined' || !window.matchMedia) return;
		// There is no devicePixelRatio change event; the idiom is a media query bound
		// to the *current* ratio, which stops matching the moment it changes.
		const atCurrentRatio = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		const onChange = () => setDpr(window.devicePixelRatio || 1);
		atCurrentRatio.addEventListener('change', onChange);
		return () => atCurrentRatio.removeEventListener('change', onChange);
	}, [dpr]);

	return dpr;
}
