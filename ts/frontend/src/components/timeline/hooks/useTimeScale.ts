import { useMemo } from 'react';
import { makeScale, overscanWindow, type TimeScale, type TimeWindow } from '../lib/timeWindow';

// Fraction of the visible span rendered beyond each edge. The scroll layer is
// (1 + 2·OVERSCAN)× the viewport width and sits at translateX(-offsetPx), so a
// transform-based pan/zoom slides pre-rendered content into view instead of
// blank space until the committed window re-renders.
export const OVERSCAN = 0.5;

export interface OverscanScale {
	/** Maps epoch-ms across the overscanned window to layer pixels. */
	scale: TimeScale;
	/** Full width of the scroll layer (viewport width + overscan on both sides). */
	layerWidth: number;
	/** Layer offset: the visible window starts at this x within the layer. */
	offsetPx: number;
}

// Build the rendering scale for a visible window measured at `width` px.
//
// `dpr` snaps the overscan margin to a whole device pixel. Tracks rasterize their
// geometry on the device grid (see PowerStateTrack), so a fractional margin would
// put the band grid and the layer offset on different grids — and the band
// covering the overscan region would then overhang the viewport edge by up to a
// device pixel, visible as a hairline of the wrong state at the track's left edge
// wherever a state boundary lands there.
export function useTimeScale(window: TimeWindow, width: number, dpr = 1): OverscanScale {
	// Key on the window's primitive bounds, not its object identity, so an
	// equal-valued window from a new render doesn't rebuild the scale.
	const { start, end } = window;
	return useMemo(() => {
		const d = dpr > 0 ? dpr : 1;
		const marginPx = Math.round(width * OVERSCAN * d) / d;
		const layerWidth = width + 2 * marginPx;
		// Derive the overscanned window from the *rounded* margin, so time→pixel
		// stays exact: the visible window still starts at precisely `marginPx`.
		return {
			scale: makeScale(overscanWindow({ start, end }, marginPx / width), layerWidth),
			layerWidth,
			offsetPx: marginPx,
		};
	}, [start, end, width, dpr]);
}
