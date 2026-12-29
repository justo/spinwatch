import { describe, it, expect } from 'vitest';
import { hatchSvg, stripeSvg, svgUrl, hatchUrl, SHADE_HATCH } from './hatch';

describe('hatchSvg', () => {
	it('emits a square tile of the requested size', () => {
		const svg = hatchSvg({ line: '#fff', tile: 8 });
		expect(svg).toContain("width='8'");
		expect(svg).toContain("height='8'");
	});

	it('allows antialiasing on diagonal strokes at fractional display scales', () => {
		expect(hatchSvg({ line: '#fff' })).not.toContain('crispEdges');
	});

	it('draws the main diagonal plus both corner continuations so tiles join up', () => {
		// Three subpaths: without the corner pieces the stripes restart at every
		// tile edge and the hatch reads as broken dashes instead of long lines.
		const d = hatchSvg({ line: '#fff', tile: 6 }).match(/d='([^']+)'/)![1];
		expect(d.match(/M/g)).toHaveLength(3);
	});

	it('mirrors the diagonal for the back direction', () => {
		const fwd = hatchSvg({ line: '#fff', tile: 6, direction: 'forward' }).match(/d='([^']+)'/)![1];
		const back = hatchSvg({ line: '#fff', tile: 6, direction: 'back' }).match(/d='([^']+)'/)![1];
		expect(fwd).toContain('M0 6 L6 0'); // "/"
		expect(back).toContain('M0 0 L6 6'); // "\"
	});

	it('bakes an opaque background in only when asked', () => {
		expect(hatchSvg({ line: '#fff', bg: '#000' })).toContain('<rect');
		expect(hatchSvg({ line: '#fff' })).not.toContain('<rect');
	});

	it('carries stroke opacity rather than baking it into the colour', () => {
		expect(hatchSvg({ line: '#7CE7FF', opacity: 0.5 })).toContain("stroke-opacity='0.5'");
	});
});

describe('stripeSvg', () => {
	it('draws a single vertical rule per tile', () => {
		const d = stripeSvg({ line: '#fff', tile: 3, strokeWidth: 1 }).match(/d='([^']+)'/)![1];
		expect(d).toBe('M0.5 0 L0.5 3');
	});
});

describe('svgUrl', () => {
	// A raw '#' terminates the URL and silently drops the stroke colour — the most
	// common way a hand-written data URI breaks.
	it('percent-encodes the colour hash', () => {
		const url = hatchUrl({ line: '#7CE7FF' });
		expect(url).toContain('%237CE7FF');
		expect(url.slice('url("data:image/svg+xml,'.length)).not.toContain('#');
	});

	it('produces a quoted css url() of an svg data uri', () => {
		expect(svgUrl('<svg/>')).toBe('url("data:image/svg+xml,%3Csvg%2F%3E")');
	});
});

describe('SHADE_HATCH', () => {
	// It sits over a background-color that carries the theme token, so it must be
	// colour-neutral — a var() inside a data URI would simply not resolve.
	it('is a neutral overlay with no css custom properties', () => {
		expect(SHADE_HATCH).not.toContain('var(');
		expect(SHADE_HATCH).toContain('%23000');
	});
});
