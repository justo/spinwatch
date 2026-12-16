import { POWER_DRAW_ORDER, type PowerBin, type PowerLevel, type RawPowerState } from '@spinwatch/shared';

// Track geometry for the drive timeline, in a viewBox one unit per second of
// the window so bins of unequal length (a DST day, a partial last day) keep their width.

export type Box = { from: number; to: number };

export const DRAW_H = 168;
const PAD_TOP = 10;

export const binSpan = (b: Pick<PowerBin, 'from' | 'to'>) => Math.max(0, b.to - b.from);

export type ColumnKey = 'awake' | 'low_power' | 'standby' | 'unobserved';

// The STATE track as one path per state, stacked top to bottom (awake, busy
// included; low power; standby; unobserved), each bin's heights its shares. One
// path per state keeps the element count flat whatever the bin count.
export function columnPaths(bins: PowerBin[], origin: number, height: number): Record<ColumnKey, string> {
	const out: Record<ColumnKey, string> = { awake: '', low_power: '', standby: '', unobserved: '' };
	for (const b of bins) {
		const span = binSpan(b) || 1;
		const s = b.seconds;
		const shares: [ColumnKey, number][] = [
			['awake', (s.busy + s.awake) / span],
			['low_power', s.low_power / span],
			['standby', s.standby / span],
			['unobserved', Math.max(0, 1 - (s.busy + s.awake + s.low_power + s.standby) / span)],
		];
		let y = 0;
		const x = b.from - origin;
		for (const [key, v] of shares) {
			if (v <= 0) continue;
			const h = v * height;
			out[key] += `M${x} ${y.toFixed(2)}h${binSpan(b)}v${h.toFixed(2)}h${-binSpan(b)}Z`;
			y += h;
		}
	}
	return out;
}

// The ACTIVITY track: busy share of each bin as one path of bars from the bottom.
export function busyPath(bins: PowerBin[], origin: number, height: number): string {
	let d = '';
	for (const b of bins) {
		const share = Math.min(1, b.seconds.busy / (binSpan(b) || 1));
		if (share <= 0) continue;
		const h = Math.max(1.5, share * height);
		d += `M${b.from - origin} ${(height - h).toFixed(2)}h${binSpan(b)}v${h.toFixed(2)}h${-binSpan(b)}Z`;
	}
	return d;
}

// Index of the bin holding t, or -1.
export function binAt(bins: PowerBin[], t: number): number {
	let lo = 0;
	let hi = bins.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const b = bins[mid]!;
		if (t < b.from) hi = mid - 1;
		else if (t >= b.to) lo = mid + 1;
		else return mid;
	}
	return -1;
}

const POWER_ORDER = POWER_DRAW_ORDER;

const rank = (s: RawPowerState) => {
	const i = POWER_ORDER.indexOf(s);
	return i < 0 ? POWER_ORDER.length : i;
};

const shown = (levels: PowerLevel[], current: RawPowerState | null) =>
	levels.filter(l => l.used || l.state === current).sort((a, b) => rank(a.state) - rank(b.state));

export function drawScale(bins: PowerBin[], levels: PowerLevel[]): number {
	const values = bins.flatMap(b => [b.avg_w ?? 0, b.no_standby_avg_w ?? 0]);
	const used = levels.filter(l => l.used);
	const placed = used.map(l => l.watts ?? l.guess ?? null).filter((w): w is number => w !== null);
	const top = Math.max(1, ...values, ...placed);
	// Headroom when an unknown level with no guess ranks above every placed one.
	const topRank = Math.min(...used.filter(l => (l.watts ?? l.guess) != null).map(l => rank(l.state)));
	const unplacedOnTop = used.some(l => l.watts === null && l.guess == null && rank(l.state) < topRank);
	return top * (unplacedOnTop ? 1.35 : 1.08);
}

export const yOf = (w: number, max: number) => PAD_TOP + (DRAW_H - PAD_TOP) * (1 - w / max);

// Step paths: a horizontal run per bin, broken where a bin has no figure.
function steps(bins: PowerBin[], origin: number, max: number, pick: (b: PowerBin) => number | null): string {
	let d = '';
	let open = false;
	for (const b of bins) {
		const v = pick(b);
		if (v === null) {
			open = false;
			continue;
		}
		const y = yOf(v, max).toFixed(2);
		d += `${open ? 'L' : 'M'}${b.from - origin} ${y}L${b.to - origin} ${y}`;
		open = true;
	}
	return d;
}

// Share of a bin's observed time the drive was busy.
export function busyShare(b: PowerBin): number {
	const s = b.seconds;
	const observed = s.busy + s.awake + s.low_power + s.standby;
	return observed > 0 ? s.busy / observed : 0;
}

export type LevelLine = {
	state: RawPowerState;
	watts: number | null;
	guess: number | null;
	typical?: boolean;
	estimate_basis?: string;
	y: number;
	current: boolean;
};

// Known levels sit at their watts. A run of unknown ones is spread evenly between
// the known levels either side of it in POWER_ORDER: above the highest known
// level, up into the headroom; below the lowest, down toward 0 W.
export function levelLines(levels: PowerLevel[], max: number, current: RawPowerState | null): LevelLine[] {
	const list = shown(levels, current);
	const ys = list.map(l => {
		const w = l.watts ?? l.guess ?? null;
		return w === null ? null : yOf(w, max);
	});
	const topY = yOf(max * 0.96, max);
	const zeroY = yOf(0, max);
	for (let i = 0; i < list.length; i++) {
		if (ys[i] !== null) continue;
		let j = i;
		while (j < list.length && ys[j] === null) j++;
		const above = i > 0 ? ys[i - 1]! : topY;
		const below = j < list.length ? ys[j]! : zeroY;
		const n = j - i;
		for (let k = 0; k < n; k++) ys[i + k] = above + ((below - above) * (k + 1)) / (n + 1);
		i = j - 1;
	}
	return list.map((l, i) => ({
		state: l.state,
		watts: l.watts,
		guess: l.watts === null ? (l.guess ?? null) : null,
		...(l.typical ? { typical: true } : {}),
		...(l.estimate_basis ? { estimate_basis: l.estimate_basis } : {}),
		y: ys[i]!,
		current: l.state === current,
	}));
}

// A bin sits at the time-weighted mix of its levels' heights: its estimated watts
// where every level is known, a position only where one is a "?" guess.
export function drawPaths(bins: PowerBin[], origin: number, max: number, lines: LevelLine[]) {
	const at = new Map(lines.map(l => [l.state, l.y]));
	const trace = stepsY(bins, origin, b => {
		let sum = 0;
		let seconds = 0;
		for (const [state, sec] of Object.entries(b.by_state ?? {}) as [RawPowerState, number][]) {
			const y = at.get(state);
			if (y === undefined || !sec) continue;
			sum += y * sec;
			seconds += sec;
		}
		if (seconds > 0) return sum / seconds;
		return b.avg_w === null ? null : yOf(b.avg_w, max);
	});
	// The no-standby estimate only differs where there was standby.
	const estimate = steps(bins, origin, max, b => (b.seconds.standby > 0 ? b.no_standby_avg_w : null));
	let saved = '';
	for (const b of bins) {
		if (b.seconds.standby <= 0 || b.avg_w === null || b.no_standby_avg_w === null) continue;
		if (b.no_standby_avg_w <= b.avg_w) continue;
		const y0 = yOf(b.no_standby_avg_w, max).toFixed(2);
		const y1 = yOf(b.avg_w, max).toFixed(2);
		saved += `M${b.from - origin} ${y0}H${b.to - origin}V${y1}H${b.from - origin}Z`;
	}
	return { trace, estimate, saved };
}

function stepsY(bins: PowerBin[], origin: number, pick: (b: PowerBin) => number | null): string {
	let d = '';
	let open = false;
	for (const b of bins) {
		const y = pick(b);
		if (y === null) {
			open = false;
			continue;
		}
		d += `${open ? 'L' : 'M'}${b.from - origin} ${y.toFixed(2)}L${b.to - origin} ${y.toFixed(2)}`;
		open = true;
	}
	return d;
}

// States in a bin that have no figure, for the readout.
export function unknownIn(b: PowerBin, lines: LevelLine[]): RawPowerState[] {
	const unknown = new Set(lines.filter(l => l.watts === null).map(l => l.state));
	return (Object.keys(b.by_state ?? {}) as RawPowerState[]).filter(s => unknown.has(s) && (b.by_state[s] ?? 0) > 0);
}

// The state a reading is priced at when not busy: 0xFF is stored as ACTIVE.
export const pricedState = (raw: RawPowerState | null): RawPowerState | null => (raw === 'ACTIVE' ? 'IDLE' : raw);

export function axisTicks(box: Box, count: number): number[] {
	const out: number[] = [];
	for (let i = 0; i <= count; i++) out.push(box.from + ((box.to - box.from) * i) / count);
	return out;
}

export type ActivitySpan = Box & { name: string };

export function clipActivity(item: ActivitySpan, box: Box): ActivitySpan | null {
	const from = Math.max(item.from, box.from);
	const to = Math.min(Math.max(item.to, item.from), box.to);
	if (from >= box.to || to < from || (to === from && from !== item.from)) return null;
	return { name: item.name, from, to };
}

export type Lane = { name: string; bars: Box[]; seconds: number };

// Process lanes: the busiest few names get a lane each, the rest share one.
export function processLanes(items: ActivitySpan[], box: Box, max = 4): Lane[] {
	const byName = new Map<string, Lane>();
	for (const it of items) {
		const clipped = clipActivity(it, box);
		if (!clipped) continue;
		const { name, from, to } = clipped;
		const lane = byName.get(name) ?? { name, bars: [], seconds: 0 };
		lane.bars.push({ from, to });
		lane.seconds += to - from;
		byName.set(name, lane);
	}
	const lanes = [...byName.values()].sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
	if (lanes.length <= max) return lanes;
	const rest = lanes.slice(max - 1);
	const other: Lane = {
		name: `${rest.length} others`,
		bars: rest.flatMap(l => l.bars),
		seconds: rest.reduce((s, l) => s + l.seconds, 0),
	};
	return [...lanes.slice(0, max - 1), other];
}

// Label positions for the levels column: each label keeps its line's height
// unless it would overlap the label below it (or the 0 W label), then it moves up.
export function labelYs(lines: LevelLine[], height = DRAW_H, gap = 11): number[] {
	const order = lines.map((l, i) => ({ y: l.y, i })).sort((a, b) => b.y - a.y);
	const out = new Array<number>(lines.length);
	let floor = height - gap;
	for (const { y, i } of order) {
		const at = Math.min(y, floor);
		out[i] = at;
		floor = at - gap;
	}
	return out;
}

export const MINI_H = 22;

// A tile's sparkline: one unit per bin, the average draw as a step line and the
// standby saving as the band up to the no-standby estimate. An unpriced bin is a gap.
export function miniDrawPaths(bins: PowerBin[], height = MINI_H): { trace: string; saved: string } {
	const max = Math.max(0.1, ...bins.flatMap(b => [b.avg_w ?? 0, b.no_standby_avg_w ?? 0]));
	const y = (w: number) => +(height - (w / max) * (height - 2)).toFixed(2);
	let trace = '';
	let saved = '';
	let open = false;
	bins.forEach((b, i) => {
		if (b.avg_w === null) {
			open = false;
			return;
		}
		const ya = y(b.avg_w);
		trace += open ? `V${ya}H${i + 1}` : `M${i} ${ya}H${i + 1}`;
		open = true;
		if (b.no_standby_avg_w !== null && b.no_standby_avg_w > b.avg_w)
			saved += `M${i} ${y(b.no_standby_avg_w)}H${i + 1}V${ya}H${i}Z`;
	});
	return { trace, saved };
}
