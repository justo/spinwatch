// Diagonal/striped fills as inline-SVG `background-image` data URIs.
//
// Why not `repeating-linear-gradient`: a gradient at a diagonal angle is resolved
// by each engine's gradient rasterizer, and they disagree badly at hairline widths.
// Chrome smooths it acceptably; Firefox and Safari produce blurred, banded, or
// unevenly-spaced stripes, and all three shift as the element resizes or the page
// zooms. An SVG tile is rasterized as ordinary geometry at device resolution and
// repeated by the normal background tiling path, so it is identical everywhere and
// stays sharp on HiDPI. Every pattern in the app goes through here.
//
// NOTE: a data URI cannot read CSS custom properties. Pass concrete colours. For
// theme-following fills, use a neutral SHADE/TINT hatch over a `background-color`
// that carries the token — the pattern then darkens/lightens whatever is beneath.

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

// The tile draws its main diagonal plus the two corner continuations, so the
// stripes run unbroken across tile seams instead of restarting at every corner.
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
		`<svg xmlns='http://www.w3.org/2000/svg' width='${t}' height='${t}' shape-rendering='crispEdges'>` +
		(bg ? `<rect width='${t}' height='${t}' fill='${bg}'/>` : '') +
		`<path d='${path}' stroke='${line}' stroke-width='${strokeWidth}' stroke-opacity='${opacity}' fill='none'/>` +
		`</svg>`
	);
}

/** Vertical stripes — same reliability argument, no diagonal involved. */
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
