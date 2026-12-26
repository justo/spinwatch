import { type ReactNode, type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscape } from '../timeline/hooks/useEscape';
import { type Placement, placePopup, visibleViewport } from './AnchoredPopup';

// Content scrolls within maxHeight, so this much room is enough to stay below.
const MIN_ROOM_BELOW = 320;

const place = (r: DOMRect, width: number): Placement =>
	placePopup(r, { width, height: MIN_ROOM_BELOW }, visibleViewport());

// The portal is still a React child of whatever rendered the button — a timeline
// surface's pointer handlers would otherwise track the crosshair under the popover.
const stop = (e: SyntheticEvent) => e.stopPropagation();

// A click-to-open tooltip: works the same for mouse, keyboard and touch, where a
// `title` works only for the first.
export function InfoPopover({
	icon,
	label,
	dialogLabel,
	title,
	width = 360,
	color = 'var(--fg-3)',
	testId,
	buttonTestId,
	children,
}: {
	icon: ReactNode;
	/** The button's accessible name. */
	label: string;
	dialogLabel: string;
	/** The same words on hover, where the content is short enough. */
	title?: string;
	width?: number;
	color?: string;
	testId?: string;
	buttonTestId?: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [pos, setPos] = useState<Placement | null>(null);
	const btn = useRef<HTMLButtonElement>(null);
	const dialog = useRef<HTMLDivElement>(null);

	const close = () => {
		setOpen(false);
		btn.current?.focus();
	};
	useEscape(open, close);

	// Portalled and fixed: callers sit inside clipped, scrolling surfaces.
	useLayoutEffect(() => {
		if (!open) return;
		const update = () => {
			if (btn.current) setPos(place(btn.current.getBoundingClientRect(), width));
		};
		update();
		window.addEventListener('resize', update);
		window.addEventListener('scroll', update, true);
		return () => {
			window.removeEventListener('resize', update);
			window.removeEventListener('scroll', update, true);
		};
	}, [open, width]);

	// Focus leaves the surface, or a timeline's keydown listener pans behind the dialog.
	const placed = pos !== null;
	useEffect(() => {
		if (open && placed) dialog.current?.focus();
	}, [open, placed]);

	return (
		<span style={{ display: 'inline-flex' }} onClick={e => e.stopPropagation()}>
			<button
				ref={btn}
				type="button"
				data-testid={buttonTestId}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={label}
				title={title}
				onClick={() => setOpen(o => !o)}
				className="sw-info-btn"
				style={{ color: open ? 'var(--accent)' : color }}
			>
				{icon}
			</button>
			{open &&
				pos &&
				createPortal(
					<div onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onWheel={stop} onKeyDown={stop}>
						<div style={{ position: 'fixed', inset: 0, zIndex: 59 }} onClick={close} />
						<div
							ref={dialog}
							role="dialog"
							aria-modal="true"
							aria-label={dialogLabel}
							data-testid={testId}
							tabIndex={-1}
							onKeyDown={e => {
								if (e.key === 'Escape') close();
								else if (e.key === 'Tab') {
									e.preventDefault();
									const stops = [...e.currentTarget.querySelectorAll<HTMLElement>('a[href], button')];
									const i = stops.indexOf(document.activeElement as HTMLElement);
									(e.shiftKey ? (stops[i - 1] ?? stops.at(-1)) : (stops[i + 1] ?? stops[0]))?.focus();
								}
							}}
							className="sw-info-pop"
							style={{ top: pos.top, bottom: pos.bottom, left: pos.left, width, maxHeight: pos.maxHeight }}
						>
							{children}
						</div>
					</div>,
					document.body,
				)}
		</span>
	);
}
