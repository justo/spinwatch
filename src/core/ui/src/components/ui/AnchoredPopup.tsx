import {
	type CSSProperties,
	type HTMLAttributes,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	type SyntheticEvent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';
import { createPortal } from 'react-dom';

const MARGIN = 8;
const GAP = 4;
const EDGE = MARGIN + GAP;

type Box = { top: number; bottom: number; left: number; right: number };
type Size = { width: number; height: number };
/** The visible area, in layout-viewport coordinates; `layoutHeight` anchors `bottom`. */
type View = Size & { left?: number; top?: number; layoutHeight?: number };
export type Align = 'start' | 'end';
export type Placement = { left: number; maxHeight: number; top?: number; bottom?: number };

/** Fixed-position placement beside an anchor: below unless it fits only above, and
 *  never past a viewport edge. `end` lines up the popup's right edge with the anchor's. */
export function placePopup(anchor: Box, size: Size, view: View, align: Align = 'start'): Placement {
	const { width, height, left: vx = 0, top: vy = 0, layoutHeight = vy + height } = view;
	const preferred = align === 'end' ? anchor.right - size.width : anchor.left;
	const left = Math.max(vx + MARGIN, Math.min(preferred, vx + width - size.width - MARGIN));
	const below = vy + height - anchor.bottom - EDGE;
	const above = anchor.top - vy - EDGE;
	if (below >= size.height || below >= above) return { left, top: anchor.bottom + GAP, maxHeight: Math.max(0, below) };
	return { left, bottom: layoutHeight - anchor.top + GAP, maxHeight: Math.max(0, above) };
}

export function offscreen(anchor: Box, view: View): boolean {
	const { width, height, left: vx = 0, top: vy = 0 } = view;
	return anchor.bottom < vy || anchor.top > vy + height || anchor.right < vx || anchor.left > vx + width;
}

// Pinch zoom shrinks the visual viewport inside the layout one that `fixed` uses.
export function visibleViewport(): View {
	const vv = window.visualViewport;
	const layoutHeight = window.innerHeight;
	if (!vv) return { width: window.innerWidth, height: layoutHeight };
	return { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height, layoutHeight };
}

const samePlacement = (a: Placement | null, b: Placement) =>
	!!a && a.left === b.left && a.top === b.top && a.bottom === b.bottom && a.maxHeight === b.maxHeight;

// The portal is still a React child of whatever rendered the anchor — a timeline
// surface's pointer handlers would otherwise track the crosshair under the popup.
const stop = (e: SyntheticEvent) => e.stopPropagation();

const FOCUSABLE =
	'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

// A menu anchored to a button, portalled so a clipped or scrolling ancestor cannot
// crop it. Mount it only while open; a click outside calls `onClose`.
export function AnchoredPopup({
	anchorRef,
	onClose,
	align = 'start',
	style,
	children,
	...rest
}: {
	anchorRef: RefObject<HTMLElement | null>;
	onClose: () => void;
	align?: Align;
	style?: CSSProperties;
	children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, 'style' | 'children'>) {
	const ref = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<Placement | null>(null);
	const close = useRef(onClose);
	useEffect(() => {
		close.current = onClose;
	});

	// Checked every frame rather than on scroll/resize: a panel above can grow and
	// move the anchor with neither event firing.
	useLayoutEffect(() => {
		let last: Placement | null = null;
		let frame = 0;
		const update = () => {
			const anchor = anchorRef.current;
			const el = ref.current;
			if (!anchor || !el) return;
			const r = anchor.getBoundingClientRect();
			const view = visibleViewport();
			if (offscreen(r, view)) return close.current();
			// scrollHeight: the natural height, even while a maxHeight is clipping it.
			const size = { width: el.offsetWidth, height: el.scrollHeight + el.offsetHeight - el.clientHeight };
			const next = placePopup(r, size, view, align);
			if (!samePlacement(last, next)) setPos((last = next));
		};
		const tick = () => {
			update();
			frame = requestAnimationFrame(tick);
		};
		update();
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [anchorRef, align]);

	// The portal sits at the end of the body, so Tab from the anchor has to be steered
	// into it. Focus moving to anything but the anchor or the popup closes it; focus
	// going nowhere (switching windows, a tap that focuses nothing) leaves it open.
	useEffect(() => {
		const anchor = anchorRef.current;
		const el = ref.current;
		if (!anchor || !el) return;
		const onKey = (e: globalThis.KeyboardEvent) => {
			if (e.key !== 'Tab' || e.shiftKey || document.activeElement !== anchor) return;
			const first = el.querySelector<HTMLElement>(FOCUSABLE);
			if (!first) return;
			e.preventDefault();
			first.focus();
		};
		const onFocusOut = (e: FocusEvent) => {
			const to = e.relatedTarget as Node | null;
			if (to && !el.contains(to) && !anchor.contains(to)) close.current();
		};
		document.addEventListener('keydown', onKey);
		anchor.addEventListener('focusout', onFocusOut);
		el.addEventListener('focusout', onFocusOut);
		return () => {
			document.removeEventListener('keydown', onKey);
			anchor.removeEventListener('focusout', onFocusOut);
			el.removeEventListener('focusout', onFocusOut);
		};
	}, [anchorRef]);
	useLayoutEffect(() => {
		const el = ref.current;
		const anchor = anchorRef.current;
		return () => {
			if (el?.contains(document.activeElement)) anchor?.focus({ preventScroll: true });
		};
	}, [anchorRef]);

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const items = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)];
		const at = items.indexOf(document.activeElement as HTMLElement);
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const step = e.key === 'ArrowDown' ? 1 : -1;
			items[(at + step + items.length) % items.length]?.focus();
			return;
		}
		if (e.key !== 'Tab' || at !== (e.shiftKey ? 0 : items.length - 1)) return;
		if (e.shiftKey) {
			e.preventDefault();
			anchorRef.current?.focus();
			return;
		}
		// Back on the anchor, the browser's own Tab carries on to the next control, and
		// focus leaving closes the popup. Kept from the document listener that steers in.
		e.stopPropagation();
		anchorRef.current?.focus({ preventScroll: true });
	};

	return createPortal(
		<div onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onWheel={stop}>
			{/* No mousedown default: focus stays put, so closing can hand it back to the anchor. */}
			<div
				style={{ position: 'fixed', inset: 0, zIndex: 59 }}
				onMouseDown={e => e.preventDefault()}
				onClick={onClose}
			/>
			<div
				ref={ref}
				// Focusable so a click on its padding keeps focus inside rather than closing it.
				tabIndex={-1}
				{...rest}
				onKeyDown={onKeyDown}
				style={{
					...style,
					position: 'fixed',
					zIndex: 60,
					maxWidth: `calc(100vw - ${2 * MARGIN}px)`,
					outline: 'none',
					overflowY: 'auto',
					...(pos
						? { left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight }
						: { left: 0, top: 0, visibility: 'hidden' }),
				}}
			>
				{children}
			</div>
		</div>,
		document.body,
	);
}
