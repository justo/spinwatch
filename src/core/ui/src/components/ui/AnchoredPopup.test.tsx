import { afterEach, describe, expect, test, vi } from 'vitest';
import { offscreen, placePopup, visibleViewport } from './AnchoredPopup';

const desktop = { width: 1280, height: 800 };
const phone = { width: 375, height: 667 };
const menu = { width: 92, height: 140 };
const box = (left: number, top: number, w = 60, h = 20) => ({ left, top, right: left + w, bottom: top + h });

describe('placePopup', () => {
	test('opens below, lined up with the anchor', () => {
		expect(placePopup(box(100, 50), menu, desktop)).toEqual({ left: 100, top: 74, maxHeight: 718 });
	});

	test('end alignment puts its right edge on the anchor’s', () => {
		expect(placePopup(box(400, 50), menu, desktop, 'end').left).toBe(368);
	});

	test('flips above when it does not fit below and there is more room above', () => {
		const p = placePopup(box(100, 700), menu, desktop);
		expect(p.top).toBeUndefined();
		expect(p.bottom).toBe(104);
		expect(p.maxHeight).toBe(688);
	});

	test('stays below when it fits there, even with more room above', () => {
		const p = placePopup(box(100, 600), menu, desktop);
		expect(p.top).toBe(624);
	});

	test('stays below, capped, when neither side fits and below has more room', () => {
		const p = placePopup(box(100, 60), { width: 92, height: 900 }, desktop);
		expect(p).toEqual({ left: 100, top: 84, maxHeight: 708 });
	});

	test('never runs off either side of a phone-width viewport', () => {
		expect(placePopup(box(330, 50, 40), menu, phone).left).toBe(275);
		expect(placePopup(box(10, 50, 40), menu, phone, 'end').left).toBe(8);
		expect(placePopup(box(0, 50), { width: 500, height: 100 }, phone).left).toBe(8);
	});

	test('keeps inside a pinch-zoomed visual viewport', () => {
		// 2× zoom on a 375×667 layout viewport, panned to its lower right quarter.
		const view = { left: 187, top: 333, width: 188, height: 334, layoutHeight: 667 };
		expect(placePopup(box(200, 360), menu, view).top).toBe(384);
		expect(placePopup(box(340, 360, 30), menu, view).left).toBe(275);
		expect(placePopup(box(180, 360, 30), menu, view, 'end').left).toBe(195);
		const above = placePopup(box(200, 620), menu, view);
		expect(above).toEqual({ left: 200, bottom: 51, maxHeight: 275 });
	});

	test('never returns a negative height', () => {
		expect(placePopup(box(100, -60), menu, desktop).maxHeight).toBeGreaterThanOrEqual(0);
	});
});

describe('offscreen', () => {
	test('only when the anchor is wholly outside the visible area', () => {
		expect(offscreen(box(100, -30), desktop)).toBe(true);
		expect(offscreen(box(100, -10), desktop)).toBe(false);
		expect(offscreen(box(100, 810), desktop)).toBe(true);
		expect(offscreen(box(100, 300), { ...desktop, top: 400 })).toBe(true);
	});
});

describe('visibleViewport', () => {
	afterEach(() => vi.unstubAllGlobals());

	test('reads the visual viewport when the browser has one', () => {
		vi.stubGlobal('visualViewport', { offsetLeft: 10, offsetTop: 20, width: 300, height: 250 });
		expect(visibleViewport()).toEqual({
			left: 10,
			top: 20,
			width: 300,
			height: 250,
			layoutHeight: window.innerHeight,
		});
	});
});
