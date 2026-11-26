import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useTimelineGestures } from './useTimelineGestures';
import { HOUR, panWindow, type TimeWindow } from '../lib/timeWindow';

// Run rAF callbacks synchronously so the coalesced commits are observable in-test.
beforeEach(() =>
	vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	}),
);
afterEach(() => {
	vi.unstubAllGlobals();
	document.body.classList.remove('dtp-dragging');
});

// happy-dom's Pointer/Wheel constructors drop the fields we care about, so build
// plain events and assign them.
function ptr(type: string, props: Record<string, unknown>): Event {
	const e = new Event(type, { bubbles: true, cancelable: true });
	Object.assign(e, { pointerId: 1, pointerType: 'mouse', button: 0, clientY: 0, ...props });
	return e;
}
function wheel(props: Record<string, unknown>): Event {
	const e = new Event('wheel', { bubbles: true, cancelable: true });
	Object.assign(e, { deltaX: 0, deltaY: 0, deltaMode: 0, clientX: 0, ...props });
	return e;
}
function key(k: string, props: Record<string, unknown> = {}): Event {
	const e = new Event('keydown', { bubbles: true, cancelable: true });
	Object.assign(e, { key: k, shiftKey: false, ...props });
	return e;
}

const win = { start: 0, end: 24 * HOUR };

function mount(opts: Partial<Parameters<typeof useTimelineGestures>[1]> = {}, window: TimeWindow = win, width = 240) {
	const onDragMove = vi.fn();
	const onPan = vi.fn();
	const onZoom = vi.fn();
	const onClick = vi.fn();
	const onJumpNow = vi.fn();
	const el = document.createElement('div');
	document.body.appendChild(el);
	renderHook(() => useTimelineGestures(el, { window, width, onDragMove, onPan, onZoom, onClick, onJumpNow, ...opts }));
	return { el, onDragMove, onPan, onZoom, onClick, onJumpNow };
}

describe('useTimelineGestures · drag pan', () => {
	it('reports the pixel delta during a drag and commits the window on release', () => {
		const { el, onDragMove, onPan, onClick } = mount();
		el.dispatchEvent(ptr('pointerdown', { clientX: 100 }));
		el.dispatchEvent(ptr('pointermove', { clientX: 160 }));
		expect(onDragMove).toHaveBeenLastCalledWith(60);
		el.dispatchEvent(ptr('pointerup', { clientX: 160 }));
		expect(onPan).toHaveBeenCalledWith(panWindow(win, 60, 240));
		expect(onDragMove).toHaveBeenLastCalledWith(0);
		expect(onClick).not.toHaveBeenCalled();
	});

	it('treats a sub-threshold press as a click, not a pan', () => {
		const { el, onPan, onClick } = mount({ threshold: 4 });
		el.dispatchEvent(ptr('pointerdown', { clientX: 100 }));
		el.dispatchEvent(ptr('pointermove', { clientX: 102 }));
		el.dispatchEvent(ptr('pointerup', { clientX: 102 }));
		expect(onPan).not.toHaveBeenCalled();
		expect(onClick).toHaveBeenCalledWith(102);
	});

	// The whole point of the pan-y/axis-lock contract: a vertical swipe belongs to
	// the page, so the timeline must let go rather than fight it.
	it('yields a vertically-dominant drag to the page', () => {
		const { el, onDragMove, onPan } = mount();
		el.dispatchEvent(ptr('pointerdown', { clientX: 100, clientY: 100 }));
		el.dispatchEvent(ptr('pointermove', { clientX: 102, clientY: 160 }));
		el.dispatchEvent(ptr('pointerup', { clientX: 102, clientY: 160 }));
		expect(onDragMove).not.toHaveBeenCalledWith(102 - 100);
		expect(onPan).not.toHaveBeenCalled();
	});

	it('suppresses text selection only for the duration of a claimed drag', () => {
		const { el } = mount();
		el.dispatchEvent(ptr('pointerdown', { clientX: 100 }));
		expect(document.body.classList.contains('dtp-dragging')).toBe(false);
		el.dispatchEvent(ptr('pointermove', { clientX: 160 }));
		expect(document.body.classList.contains('dtp-dragging')).toBe(true);
		el.dispatchEvent(ptr('pointerup', { clientX: 160 }));
		expect(document.body.classList.contains('dtp-dragging')).toBe(false);
	});

	// A cancelled touch used to leave --dtp-pan wedged at its last offset.
	it('resets the transform without committing when the gesture is cancelled', () => {
		const { el, onDragMove, onPan } = mount();
		el.dispatchEvent(ptr('pointerdown', { clientX: 100 }));
		el.dispatchEvent(ptr('pointermove', { clientX: 160 }));
		el.dispatchEvent(ptr('pointercancel', { clientX: 160 }));
		expect(onDragMove).toHaveBeenLastCalledWith(0);
		expect(onPan).not.toHaveBeenCalled();
		expect(document.body.classList.contains('dtp-dragging')).toBe(false);
	});

	it('swallows the click that ends a drag so it cannot also activate a bar', () => {
		const { el } = mount();
		const onBarClick = vi.fn();
		const bar = document.createElement('div');
		bar.addEventListener('click', onBarClick);
		el.appendChild(bar);

		el.dispatchEvent(ptr('pointerdown', { clientX: 100 }));
		el.dispatchEvent(ptr('pointermove', { clientX: 160 }));
		el.dispatchEvent(ptr('pointerup', { clientX: 160 }));
		bar.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
		expect(onBarClick).not.toHaveBeenCalled();

		// …and only that one click: the next is a real one.
		bar.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
		expect(onBarClick).toHaveBeenCalledTimes(1);
	});
});

describe('useTimelineGestures · pinch zoom', () => {
	it('zooms in when two pointers spread apart', () => {
		const { el, onZoom } = mount();
		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100 }));
		el.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		el.dispatchEvent(ptr('pointermove', { pointerId: 2, pointerType: 'touch', clientX: 220 }));
		const w = onZoom.mock.calls.at(-1)![0] as TimeWindow;
		expect(w.end - w.start).toBeLessThan(24 * HOUR);
	});

	it('zooms out when two pointers close together', () => {
		const { el, onZoom } = mount();
		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 40 }));
		el.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 200 }));
		el.dispatchEvent(ptr('pointermove', { pointerId: 2, pointerType: 'touch', clientX: 80 }));
		const w = onZoom.mock.calls.at(-1)![0] as TimeWindow;
		expect(w.end - w.start).toBeGreaterThan(24 * HOUR);
	});

	it('hears a lift that lands outside the surface, so the next touch still pans', () => {
		const { el, onDragMove } = mount();
		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100, isPrimary: true }));
		el.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		document.body.dispatchEvent(ptr('pointerup', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		el.dispatchEvent(ptr('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 100 }));

		el.dispatchEvent(ptr('pointerdown', { pointerId: 3, pointerType: 'touch', clientX: 100 }));
		el.dispatchEvent(ptr('pointermove', { pointerId: 3, pointerType: 'touch', clientX: 160 }));
		expect(onDragMove).toHaveBeenLastCalledWith(60);
	});

	it('hears a lift stopped by a descendant so the remaining finger can pan', () => {
		const { el, onDragMove, onClick } = mount();
		const child = document.createElement('div');
		el.appendChild(child);
		child.addEventListener('pointerup', event => event.stopPropagation());

		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100 }));
		child.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		child.dispatchEvent(ptr('pointerup', { pointerId: 2, pointerType: 'touch', clientX: 140 }));

		el.dispatchEvent(ptr('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 160 }));
		expect(onDragMove).toHaveBeenLastCalledWith(60);
		expect(onClick).not.toHaveBeenCalled();
	});

	it('a new first finger clears fingers whose lift never arrived at all', () => {
		const { el, onDragMove } = mount();
		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100, isPrimary: true }));
		el.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		el.dispatchEvent(ptr('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 100 }));

		el.dispatchEvent(ptr('pointerdown', { pointerId: 3, pointerType: 'touch', clientX: 100, isPrimary: true }));
		el.dispatchEvent(ptr('pointermove', { pointerId: 3, pointerType: 'touch', clientX: 160 }));
		expect(onDragMove).toHaveBeenLastCalledWith(60);
	});

	it('does not treat a two-finger gesture as a click when the fingers lift', () => {
		const { el, onClick } = mount();
		el.dispatchEvent(ptr('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100 }));
		el.dispatchEvent(ptr('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		el.dispatchEvent(ptr('pointerup', { pointerId: 2, pointerType: 'touch', clientX: 140 }));
		el.dispatchEvent(ptr('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 100 }));
		expect(onClick).not.toHaveBeenCalled();
	});
});

describe('useTimelineGestures · wheel', () => {
	it('zooms out on a positive delta and in on a negative one', () => {
		const { el, onZoom } = mount();
		el.dispatchEvent(wheel({ deltaY: 200, clientX: 120 }));
		expect((onZoom.mock.calls[0][0] as TimeWindow).end - (onZoom.mock.calls[0][0] as TimeWindow).start).toBeGreaterThan(
			24 * HOUR,
		);
		el.dispatchEvent(wheel({ deltaY: -200, clientX: 120 }));
		const w = onZoom.mock.calls.at(-1)![0] as TimeWindow;
		expect(w.end - w.start).toBeLessThan(24 * HOUR);
	});

	it('anchors the zoom on the cursor position', () => {
		const { el, onZoom } = mount(); // x=60 of 240 → 25% → t = 6h
		el.dispatchEvent(wheel({ deltaY: -200, clientX: 60 }));
		const w = onZoom.mock.calls[0][0] as TimeWindow;
		expect((6 * HOUR - w.start) / (w.end - w.start)).toBeCloseTo(0.25, 6);
	});

	// Firefox reports wheel deltas in lines; at the raw sensitivity that barely
	// moved the window at all.
	it('normalizes line-mode deltas so the gesture zooms the same everywhere', () => {
		const { el, onZoom } = mount();
		el.dispatchEvent(wheel({ deltaY: 3, deltaMode: 1, clientX: 120 }));
		const lines = onZoom.mock.calls[0][0] as TimeWindow;
		el.dispatchEvent(wheel({ deltaY: 48, deltaMode: 0, clientX: 120 }));
		const pixels = onZoom.mock.calls.at(-1)![0] as TimeWindow;
		expect(lines.end - lines.start).toBeCloseTo(pixels.end - pixels.start, 6);
	});

	it('leaves Ctrl/Cmd-wheel to the browser', () => {
		const { el, onZoom, onPan } = mount();
		for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
			const e = wheel({ deltaY: -100, ...mod });
			el.dispatchEvent(e);
			expect(e.defaultPrevented).toBe(false);
		}
		expect(onZoom).not.toHaveBeenCalled();
		expect(onPan).not.toHaveBeenCalled();
	});

	it('pans instead of zooming on a horizontal wheel', () => {
		const { el, onPan, onZoom } = mount();
		el.dispatchEvent(wheel({ deltaX: 60, clientX: 120 }));
		expect(onZoom).not.toHaveBeenCalled();
		expect(onPan).toHaveBeenCalledWith(panWindow(win, -60, 240));
	});
});

describe('useTimelineGestures · keyboard', () => {
	it('pans with the arrow keys and zooms with +/-', () => {
		const { el, onPan, onZoom } = mount();
		el.dispatchEvent(key('ArrowRight'));
		const panned = onPan.mock.calls[0][0] as TimeWindow;
		expect(panned.start).toBeGreaterThan(win.start);
		expect(panned.end - panned.start).toBe(24 * HOUR);

		el.dispatchEvent(key('+'));
		expect((onZoom.mock.calls[0][0] as TimeWindow).end - (onZoom.mock.calls[0][0] as TimeWindow).start).toBeLessThan(
			24 * HOUR,
		);
	});

	it('leaves Ctrl/Cmd +/- to the browser', () => {
		const { el, onZoom } = mount();
		const e = key('-', { ctrlKey: true });
		el.dispatchEvent(e);
		expect(onZoom).not.toHaveBeenCalled();
		expect(e.defaultPrevented).toBe(false);
	});

	it('re-anchors on the live edge with Home', () => {
		const { el, onJumpNow } = mount();
		el.dispatchEvent(key('Home'));
		expect(onJumpNow).toHaveBeenCalled();
	});
});
