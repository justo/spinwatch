import { createContext, useContext, useMemo, type ReactNode } from 'react';

// Per-group imperative drag controller (design §1.6/§1.8). It owns the fast path
// for in-flight pans: a single shared drag offset and a registry of every mounted
// panel's scroll-layer node. During a drag the panel feeds pixel deltas in; the
// controller writes `--dtp-pan` to *every* registered layer, so a drag on one panel
// slides all grouped panels in lockstep — GPU-composited, zero React renders. On
// release the panel commits the equivalent window to the store (one render), and
// the offset resets to 0; the re-render lands exactly where the transform left it.
export interface TimelineGroupController {
	/** Register a scroll-layer node; returns an unregister fn. */
	registerLayer(node: HTMLElement): () => void;
	/** Set the live drag offset (px). 0 commits the reset synchronously. */
	setDragOffset(dx: number): void;
}

export function createGroupController(): TimelineGroupController {
	const layers = new Set<HTMLElement>();
	let offset = 0;
	let frame = 0;

	// Snap the offset to whole device pixels. Tracks rasterize their geometry on the
	// device grid so band boundaries stay crisp (see PowerStateTrack); translating
	// the layer by a fractional device pixel would drag every one of those
	// boundaries back off the grid mid-drag, re-introducing the antialiased seams
	// as hairline "holes". The residual is at most half a device pixel, so the pan
	// still tracks the pointer indistinguishably.
	const snap = (px: number): number => {
		const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
		return Math.round(px * dpr) / dpr;
	};

	const flush = () => {
		frame = 0;
		const v = `${snap(offset)}px`;
		for (const node of layers) node.style.setProperty('--dtp-pan', v);
	};

	return {
		registerLayer(node) {
			layers.add(node);
			node.style.setProperty('--dtp-pan', `${snap(offset)}px`);
			return () => {
				layers.delete(node);
			};
		},
		setDragOffset(dx) {
			offset = dx;
			// Release (dx === 0) must apply now: the store commit re-renders the shifted
			// window in this same tick, and a trailing rAF reset would flash a 1-frame
			// snap. Non-zero moves are rAF-coalesced — pointermove may outrun the frame.
			if (dx === 0) {
				if (frame) {
					cancelAnimationFrame(frame);
					frame = 0;
				}
				flush();
				return;
			}
			if (!frame) frame = requestAnimationFrame(flush);
		},
	};
}

// null = no provider. Panels fall back to a private controller (single-panel
// behaviour: a drag slides only that panel's own layer).
const GroupCtx = createContext<TimelineGroupController | null>(null);

// Wrap the panels of one group so their drags/zoom/hover slide in lockstep. The
// shared view state (window, hoverTime) already syncs through the store; this adds
// the imperative cross-panel drag path the store can't carry per-frame.
export function TimelineGroupProvider({ children }: { children: ReactNode }) {
	const controller = useMemo(() => createGroupController(), []);
	return <GroupCtx.Provider value={controller}>{children}</GroupCtx.Provider>;
}

// Returns the group controller if inside a provider, else a private per-call
// controller (memoized by the caller) so a lone panel still pans itself.
export function useGroupController(fallback: TimelineGroupController): TimelineGroupController {
	return useContext(GroupCtx) ?? fallback;
}
