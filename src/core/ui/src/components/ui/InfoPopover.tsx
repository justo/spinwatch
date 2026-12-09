import { type ReactNode, type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscape } from '../timeline/hooks/useEscape';

const MIN_ROOM_BELOW = 320;

type Placement = { left: number; maxHeight: number; top?: number; bottom?: number };

function place(r: DOMRect, width: number): Placement {
	const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
	const below = window.innerHeight - r.bottom - 12;
	const above = r.top - 12;
	if (below >= MIN_ROOM_BELOW || below >= above) return { left, top: r.bottom + 4, maxHeight: below };
	return { left, bottom: window.innerHeight - r.top + 4, maxHeight: above };
}

// The portal is still a React child of whatever rendered the button — a timeline
// surface's pointer handlers would otherwise track the crosshair under the popover.
const stop = (e: SyntheticEvent) => e.stopPropagation();

// A click-to-open tooltip: works the same for mouse, keyboard and touch, where a
// `title` works only for the first.
export function InfoPopover({
	icon,
	label,
	dialogLabel,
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
						<div style={{ position: 'fixed', inset: 0, zIndex: 79 }} onClick={close} />
						<div
							ref={dialog}
							role="dialog"
							aria-modal="true"
							aria-label={dialogLabel}
							data-testid={testId}
							tabIndex={-1}
							onKeyDown={e => {
								if (e.key === 'Escape') close();
								else if (e.key === 'Tab') e.preventDefault();
							}}
							className="sw-info-pop"
							style={{ top: pos.top, bottom: pos.bottom, left: pos.left, width, maxHeight: pos.maxHeight, zIndex: 80 }}
						>
							{children}
						</div>
					</div>,
					document.body,
				)}
		</span>
	);
}
