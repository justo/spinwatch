import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// A tap on something interactive does its job; only passive text gets a tip.
const INTERACTIVE = 'a, button, input, select, textarea, label, summary, [role="button"], [role="link"]';
const MARGIN = 8;
const GAP = 6;

interface Open {
	anchor: Element;
	text: string;
}

// Touch has no hover, so a `title` is unreadable on a phone. A tap on a passive
// element that carries one shows its text; the next press anywhere dismisses it.
export function TouchTitles() {
	const [open, setOpen] = useState<Open | null>(null);
	const lastPointer = useRef('mouse');
	const ref = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const onDown = (e: PointerEvent) => {
			lastPointer.current = e.pointerType;
			setOpen(cur => (cur && !cur.anchor.contains(e.target as Node) ? null : cur));
		};
		const onClick = (e: MouseEvent) => {
			if (lastPointer.current !== 'touch') return;
			const anchor = (e.target as Element | null)?.closest?.('[title]');
			const text = anchor?.getAttribute('title')?.trim();
			if (!anchor || !text || anchor.closest(INTERACTIVE)) return;
			setOpen(cur => (cur?.anchor === anchor ? null : { anchor, text }));
		};
		const close = () => setOpen(null);
		document.addEventListener('pointerdown', onDown, true);
		document.addEventListener('click', onClick);
		window.addEventListener('scroll', close, true);
		window.addEventListener('resize', close);
		return () => {
			document.removeEventListener('pointerdown', onDown, true);
			document.removeEventListener('click', onClick);
			window.removeEventListener('scroll', close, true);
			window.removeEventListener('resize', close);
		};
	}, []);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!open || !el) return;
		const r = open.anchor.getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const left = Math.min(Math.max(MARGIN, r.left + r.width / 2 - el.offsetWidth / 2), vw - el.offsetWidth - MARGIN);
		const below = r.bottom + GAP;
		const fitsBelow = below + el.offsetHeight <= window.innerHeight - MARGIN;
		el.style.left = `${left}px`;
		el.style.top = `${fitsBelow ? below : Math.max(MARGIN, r.top - GAP - el.offsetHeight)}px`;
	}, [open]);

	if (!open) return null;
	return createPortal(
		<div ref={ref} role="tooltip" data-testid="touch-title" className="sw-touch-title">
			{open.text}
		</div>,
		document.body,
	);
}
