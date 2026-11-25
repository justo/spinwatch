import { useEffect, useRef } from 'react';
import { makeScale, panWindow, zoomWindow, MIN_SPAN, MAX_SPAN, type TimeWindow } from '../lib/timeWindow';

export interface TimelineGestureOpts {
	window: TimeWindow;
	width: number;
	/** Imperative transform feedback during a one-pointer drag (px). 0 on release. */
	onDragMove: (dxPx: number) => void;
	/** Commit a panned window (drag release, wheel/shift pan, keyboard). */
	onPan: (w: TimeWindow) => void;
	/** Commit a zoomed window (wheel, pinch, double-tap, keyboard). */
	onZoom: (w: TimeWindow) => void;
	/** A press that never became a drag, at this clientX. */
	onClick?: (clientX: number) => void;
	/** Home key → re-anchor on the live edge. */
	onJumpNow?: () => void;
	/** Movement (px) below which a press is a click, not a drag. */
	threshold?: number;
	/**
	 * How far the layer may slide before the window is committed and the drag
	 * re-anchored — i.e. how much pre-rendered content sits beyond each edge.
	 * Dragging past it would pull blank track into view.
	 */
	maxPanPx?: number;
	/** ms of normalized wheel delta → zoom-factor exponent. */
	wheelSensitivity?: number;
}

const LIMITS = { min: MIN_SPAN, max: MAX_SPAN };

// Wheel deltas arrive in three units depending on browser and device. Normalize to
// pixels so the same gesture zooms the same amount everywhere — Firefox reports
// lines, and at the raw sensitivity a line-mode wheel barely moves the window.
const LINE_PX = 16;
const PAGE_PX = 400;
function wheelPixels(e: WheelEvent, delta: number): number {
	if (e.deltaMode === 1) return delta * LINE_PX;
	if (e.deltaMode === 2) return delta * PAGE_PX;
	return delta;
}

// Every timeline gesture on one surface: drag-pan, two-finger pinch-zoom, wheel
// zoom / shift-wheel pan, double-click zoom, and keyboard pan/zoom.
//
// They live together because they share pointer bookkeeping — a second finger has
// to take a drag out of flight and hand its position to the pinch, and a lifted
// finger has to hand it back, neither of which is expressible as two independent
// hooks fighting over the same element. The transform/commit split is unchanged
// from the drag-only design: a live drag only writes `--dtp-pan` (compositor, no
// React render) and commits one window on release, while zoom commits one
// rAF-throttled window per frame.
//
// The surface is expected to carry `touch-action: pan-y`, so a vertical swipe still
// scrolls the page and the browser hands us a pointercancel — a horizontal drag is
// only claimed (and the page's text selection suppressed) once it out-runs the
// vertical component, which is what stops "I tried to scroll and selected the UI".
export function useTimelineGestures(
	el: HTMLElement | null,
	{
		window: win,
		width,
		onDragMove,
		onPan,
		onZoom,
		onClick,
		onJumpNow,
		threshold = 4,
		maxPanPx = Number.POSITIVE_INFINITY,
		wheelSensitivity = 0.0015,
	}: TimelineGestureOpts,
): void {
	// Latest inputs in a ref so the listeners (attached once per element) stay
	// current without re-binding on every window change.
	const live = useRef({
		window: win,
		width,
		onDragMove,
		onPan,
		onZoom,
		onClick,
		onJumpNow,
		threshold,
		maxPanPx,
		wheelSensitivity,
	});
	useEffect(() => {
		live.current = {
			window: win,
			width,
			onDragMove,
			onPan,
			onZoom,
			onClick,
			onJumpNow,
			threshold,
			maxPanPx,
			wheelSensitivity,
		};
	});

	useEffect(() => {
		if (!el) return;

		const pointers = new Map<number, { x: number; y: number }>();
		let drag: {
			id: number;
			startX: number;
			startY: number;
			dx: number;
			claimed: boolean;
			/** Re-armed from a pinch's last finger — its release is not a click. */
			fromPinch: boolean;
		} | null = null;
		let pinch: { startDist: number; startMidX: number; anchorT: number; base: TimeWindow } | null = null;
		// A drag or pinch that ends on top of a track element must not also fire that
		// element's click — you were panning, not picking.
		let suppressClick = false;
		let scheduled = false;
		let frame = 0;
		let queued: { kind: 'zoom' | 'pan'; window: TimeWindow } | null = null;

		const commit = (kind: 'zoom' | 'pan', w: TimeWindow) => {
			queued = { kind, window: w };
			// `scheduled` is the latch, not `frame`: the rAF handle is assigned *after*
			// the callback body would clear it, so a synchronous frame (tests, some
			// polyfills) would otherwise leave the latch stuck and drop every commit
			// after the first.
			if (scheduled) return;
			scheduled = true;
			frame = requestAnimationFrame(() => {
				scheduled = false;
				const q = queued;
				queued = null;
				if (!q) return;
				if (q.kind === 'zoom') live.current.onZoom(q.window);
				else live.current.onPan(q.window);
			});
		};
		// The window a queued-but-unflushed commit already moved us to, so gestures
		// that fire faster than a frame compose instead of fighting each other.
		const currentWindow = () => queued?.window ?? live.current.window;

		const setDragging = (on: boolean) => {
			if (on) {
				el.setAttribute('data-dragging', '');
				document.body.classList.add('dtp-dragging');
			} else {
				el.removeAttribute('data-dragging');
				document.body.classList.remove('dtp-dragging');
			}
		};

		const endDrag = () => {
			if (drag?.claimed) setDragging(false);
			drag = null;
			live.current.onDragMove(0);
		};

		const beginPinch = () => {
			const pts = [...pointers.values()];
			if (pts.length < 2) return;
			// Fold any in-flight drag into the window first, so the pinch starts from
			// where the content actually sits rather than snapping back by its offset.
			let base = currentWindow();
			if (drag?.claimed && drag.dx !== 0) base = panWindow(base, drag.dx, live.current.width);
			endDrag();

			const rect = el.getBoundingClientRect();
			const midX = (pts[0].x + pts[1].x) / 2;
			pinch = {
				startDist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
				startMidX: midX,
				anchorT: makeScale(base, live.current.width).timeAt(midX - rect.left),
				base,
			};
			suppressClick = true;
		};

		const onPointerDown = (e: PointerEvent) => {
			if (e.pointerType === 'mouse' && e.button !== 0) return;
			suppressClick = false;
			// A primary pointer means no other is down: anything still tracked lost its lift.
			if (e.isPrimary && pointers.size > 0) {
				pointers.clear();
				pinch = null;
				endDrag();
			}
			pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

			if (pointers.size >= 2) {
				beginPinch();
				return;
			}
			// Don't capture yet: a press that never crosses the threshold is a click,
			// and capturing here would swallow the `click` a track element needs
			// (gestures live on the container, so element clicks coexist — design §2.3).
			drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, dx: 0, claimed: false, fromPinch: false };
		};

		const onPointerMove = (e: PointerEvent) => {
			const pt = pointers.get(e.pointerId);
			if (pt) {
				pt.x = e.clientX;
				pt.y = e.clientY;
			}

			if (pinch && pointers.size >= 2) {
				e.preventDefault();
				const pts = [...pointers.values()];
				const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
				const midX = (pts[0].x + pts[1].x) / 2;
				// Fingers apart → dist grows → factor < 1 → span shrinks → zoom in.
				const zoomed = zoomWindow(pinch.base, pinch.anchorT, pinch.startDist / dist, LIMITS);
				// …then slide so the anchor instant stays under the moving midpoint.
				commit('zoom', panWindow(zoomed, midX - pinch.startMidX, live.current.width));
				return;
			}

			if (!drag || e.pointerId !== drag.id) return;
			drag.dx = e.clientX - drag.startX;
			const dy = e.clientY - drag.startY;
			if (!drag.claimed) {
				// Vertical intent wins: let go so the page scrolls (touch-action: pan-y
				// means the browser takes it from here and sends us a pointercancel).
				if (Math.abs(dy) > live.current.threshold && Math.abs(dy) > Math.abs(drag.dx)) {
					drag = null;
					return;
				}
				if (Math.abs(drag.dx) <= live.current.threshold) return;
				drag.claimed = true;
				setDragging(true);
				el.setPointerCapture?.(e.pointerId);
			}
			// Claimed: this is our gesture, so no text selection and no page scroll.
			e.preventDefault();

			// A drag longer than the overscan margin would slide past the end of the
			// pre-rendered content and pull blank track into view. Commit what we have
			// and re-anchor here, so the layer refills and the gesture continues from
			// zero — visually seamless, because the committed window lands exactly
			// where the transform had it.
			const limit = live.current.maxPanPx;
			if (Number.isFinite(limit) && Math.abs(drag.dx) >= limit) {
				live.current.onPan(panWindow(currentWindow(), drag.dx, live.current.width));
				live.current.onDragMove(0);
				drag.startX = e.clientX;
				drag.startY = e.clientY;
				drag.dx = 0;
				suppressClick = true;
				return;
			}
			live.current.onDragMove(drag.dx);
		};

		const onPointerUp = (e: PointerEvent, stray = false) => {
			pointers.delete(e.pointerId);

			if (pinch) {
				if (pointers.size >= 2) return;
				pinch = null;
				// One finger left: hand the gesture back to pan from where it is, so
				// lifting a finger mid-pinch doesn't jump the window.
				const [rest] = [...pointers.entries()];
				drag = rest
					? { id: rest[0], startX: rest[1].x, startY: rest[1].y, dx: 0, claimed: false, fromPinch: true }
					: null;
				return;
			}

			if (!drag || e.pointerId !== drag.id) return;
			const { dx, claimed, fromPinch } = drag;
			if (claimed) el.releasePointerCapture?.(e.pointerId);
			// A cancel (browser took over for a scroll, or the touch was interrupted)
			// aborts rather than commits — and, critically, still resets the transform,
			// so a cancelled touch can't leave the stack wedged at an offset.
			const aborted = stray || e.type === 'pointercancel';
			endDrag();
			if (aborted) return;
			if (claimed) {
				suppressClick = true;
				live.current.onPan(panWindow(currentWindow(), dx, live.current.width));
			} else if (!fromPinch) {
				// The last finger of a pinch lifting is the end of that gesture, not a tap.
				live.current.onClick?.(e.clientX);
			}
		};

		const onWheel = (e: WheelEvent) => {
			// Ctrl/Cmd-wheel (and a desktop trackpad pinch, which arrives as one) is the
			// browser's page zoom. Never take it over.
			if (e.ctrlKey || e.metaKey) return;
			e.preventDefault();
			const { width: px, wheelSensitivity: s } = live.current;
			const w = currentWindow();
			// Shift-wheel, or a horizontally-dominant wheel (trackpad two-finger swipe,
			// tilt wheel), pans instead of zooming.
			if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
				const dx = wheelPixels(e, e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX);
				commit('pan', panWindow(w, -dx, px));
				return;
			}
			const rect = el.getBoundingClientRect();
			const cursorT = makeScale(w, px).timeAt(e.clientX - rect.left);
			commit('zoom', zoomWindow(w, cursorT, Math.exp(wheelPixels(e, e.deltaY) * s), LIMITS));
		};

		// Double-click zooms in on the cursor — the cheapest way to drill into a spike
		// without hunting for the right wheel amount.
		const onDoubleClick = (e: MouseEvent) => {
			e.preventDefault();
			const w = currentWindow();
			const rect = el.getBoundingClientRect();
			const cursorT = makeScale(w, live.current.width).timeAt(e.clientX - rect.left);
			commit('zoom', zoomWindow(w, cursorT, e.altKey ? 2 : 0.5, LIMITS));
		};

		const onKeyDown = (e: KeyboardEvent) => {
			// Ctrl/Cmd +/- is the browser's page zoom; swallowing it traps keyboard users.
			if (e.ctrlKey || e.metaKey || e.altKey) return;
			const w = currentWindow();
			const span = w.end - w.start;
			const step = span * (e.shiftKey ? 0.5 : 0.1);
			switch (e.key) {
				case 'ArrowLeft':
					commit('pan', { start: w.start - step, end: w.end - step });
					break;
				case 'ArrowRight':
					commit('pan', { start: w.start + step, end: w.end + step });
					break;
				case '+':
				case '=':
					commit('zoom', zoomWindow(w, w.start + span / 2, 0.5, LIMITS));
					break;
				case '-':
				case '_':
					commit('zoom', zoomWindow(w, w.start + span / 2, 2, LIMITS));
					break;
				case 'Home':
					live.current.onJumpNow?.();
					break;
				default:
					return;
			}
			e.preventDefault();
		};

		// A committed drag/pinch must not also activate whatever it happened to end on.
		const onClickCapture = (e: MouseEvent) => {
			if (!suppressClick) return;
			suppressClick = false;
			e.stopPropagation();
			e.preventDefault();
		};
		// Kill the browser's native text/image drag so a press never starts a selection.
		const onDragStart = (e: Event) => e.preventDefault();

		el.addEventListener('pointerdown', onPointerDown as EventListener);
		el.addEventListener('pointermove', onPointerMove as EventListener);
		el.addEventListener('pointerup', onPointerUp as EventListener);
		el.addEventListener('pointercancel', onPointerUp as EventListener);
		// A lift outside the surface (its target unmounted mid-pinch, or a popover
		// stopped propagation) must still end that finger. Capture phase, so nothing
		// below the window can swallow it.
		const onStrayEnd = (e: PointerEvent) => {
			if (pointers.has(e.pointerId) && !el.contains(e.target as Node)) onPointerUp(e, true);
		};
		window.addEventListener('pointerup', onStrayEnd, true);
		window.addEventListener('pointercancel', onStrayEnd, true);
		el.addEventListener('wheel', onWheel, { passive: false });
		el.addEventListener('dblclick', onDoubleClick as EventListener);
		el.addEventListener('keydown', onKeyDown as EventListener);
		el.addEventListener('click', onClickCapture as EventListener, true);
		el.addEventListener('dragstart', onDragStart);

		return () => {
			el.removeEventListener('pointerdown', onPointerDown as EventListener);
			el.removeEventListener('pointermove', onPointerMove as EventListener);
			el.removeEventListener('pointerup', onPointerUp as EventListener);
			el.removeEventListener('pointercancel', onPointerUp as EventListener);
			window.removeEventListener('pointerup', onStrayEnd, true);
			window.removeEventListener('pointercancel', onStrayEnd, true);
			el.removeEventListener('wheel', onWheel);
			el.removeEventListener('dblclick', onDoubleClick as EventListener);
			el.removeEventListener('keydown', onKeyDown as EventListener);
			el.removeEventListener('click', onClickCapture as EventListener, true);
			el.removeEventListener('dragstart', onDragStart);
			if (frame) cancelAnimationFrame(frame);
			// Unmounting mid-drag must not leave the whole document unselectable.
			setDragging(false);
		};
	}, [el]);
}
