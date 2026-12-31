// SVG tiles keep hairline spacing stable as bands resize. Diagonal CSS
// gradients can shift or blur as the browser rounds the stripe positions.

export type HatchDirection = 'forward' | 'back'; // "/" or "\"

export interface HatchOpts {
	/** Stroke colour. Concrete value — `var(...)` will not resolve inside the URI. */
	line: string;
	opacity?: number;
	/** Optional opaque tile background, baked in so the result is one `background`. */
	bg?: string;
	/** Tile size in px; also sets the stripe period. */
	tile?: number;
	strokeWidth?: number;
	direction?: HatchDirection;
}

// Leave diagonals antialiased. Firefox snaps crispEdges strokes to different
// weights across rows at fractional display scales.
export function hatchSvg({
	line,
	opacity = 1,
	bg,
	tile = 6,
	strokeWidth = 1,
	direction = 'forward',
}: HatchOpts): string {
	const t = tile;
	const path =
		direction === 'forward'
			? `M0 ${t} L${t} 0 M${-1} ${1} L${1} ${-1} M${t - 1} ${t + 1} L${t + 1} ${t - 1}`
			: `M0 0 L${t} ${t} M${-1} ${t - 1} L${1} ${t + 1} M${t - 1} ${-1} L${t + 1} ${1}`;
	return (
		`<svg xmlns='http://www.w3.org/2000/svg' width='${t}' height='${t}'>` +
		(bg ? `<rect width='${t}' height='${t}' fill='${bg}'/>` : '') +
		`<path d='${path}' stroke='${line}' stroke-width='${strokeWidth}' stroke-opacity='${opacity}' fill='none'/>` +
		`</svg>`
	);
}

export function stripeSvg({ line, opacity = 1, bg, tile = 3, strokeWidth = 1 }: Omit<HatchOpts, 'direction'>): string {
	const t = tile;
	return (
		`<svg xmlns='http://www.w3.org/2000/svg' width='${t}' height='${t}' shape-rendering='crispEdges'>` +
		(bg ? `<rect width='${t}' height='${t}' fill='${bg}'/>` : '') +
		`<path d='M${strokeWidth / 2} 0 L${strokeWidth / 2} ${t}' stroke='${line}' stroke-width='${strokeWidth}' ` +
		`stroke-opacity='${opacity}' fill='none'/>` +
		`</svg>`
	);
}

/** Wrap raw SVG markup as a CSS `url(...)` value. */
export function svgUrl(svg: string): string {
	return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export const hatchUrl = (opts: HatchOpts): string => svgUrl(hatchSvg(opts));
export const stripeUrl = (opts: Omit<HatchOpts, 'direction'>): string => svgUrl(stripeSvg(opts));

// A colour-neutral darkening hatch. Laid over a `background-color` that carries a
// theme token, so the fill still follows the theme while the pattern itself needs
// no custom properties. Back-slashed to read distinctly from the forward-slashed
// no-data hatch on the power track.
export const SHADE_HATCH = hatchUrl({
	line: '#000',
	opacity: 0.26,
	tile: 6,
	strokeWidth: 2,
	direction: 'back',
});
