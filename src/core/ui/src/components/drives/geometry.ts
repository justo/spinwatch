import type { PowerBin, PowerLevel, RawPowerState } from '@spinwatch/shared';

// Track geometry for the drive timeline, in a viewBox one unit per second of
// the window so bins of unequal length (a DST day, a partial last day) keep their width.

export type Box = { from: number; to: number };

export const DRAW_H = 168;
const PAD_TOP = 10;

export const binSpan = (b: Pick<PowerBin, 'from' | 'to'>) => Math.max(0, b.to - b.from);

export type ColumnKey = 'awake' | 'low_power' | 'standby' | 'unobserved';

// The POWER track as one path per state, stacked top to bottom (awake, busy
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

export function drawScale(bins: PowerBin[], levels: PowerLevel[]): number {
	const values = bins.flatMap(b => [b.avg_w ?? 0, b.no_standby_avg_w ?? 0]);
	const known = levels.filter(l => l.used && l.watts !== null).map(l => l.watts as number);
	const top = Math.max(1, ...values, ...known);
	// Headroom for the line of a level the datasheet gives no figure for.
	return top * (levels.some(l => l.used && l.watts === null) ? 1.35 : 1.08);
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

// `unknownY`: where the ACTIVE (?) line sits when the datasheet has no ACTIVE
// figure. Busy time is then priced at idle, so the trace would never rise; instead
// a busy bin is drawn its busy share of the way up to that line, in its own
// `proxy` path, because that height is a share, not watts.
export function drawPaths(bins: PowerBin[], origin: number, max: number, unknownY: number | null = null) {
	let trace = '';
	let proxy = '';
	let open = false;
	let prev: { x: number; y: number; lifted: boolean } | null = null;
	for (const b of bins) {
		if (b.avg_w === null) {
			open = false;
			prev = null;
			continue;
		}
		const base = yOf(b.avg_w, max);
		const share = unknownY === null ? 0 : busyShare(b);
		const lifted = share > 0;
		const y = lifted ? base + share * (unknownY! - base) : base;
		const x0 = b.from - origin;
		const x1 = b.to - origin;
		const seg = `L${x1} ${y.toFixed(2)}`;
		if (lifted) {
			// Joined to the step before so the two paths read as one line.
			proxy += prev ? `M${x0} ${prev.y.toFixed(2)}L${x0} ${y.toFixed(2)}` : `M${x0} ${y.toFixed(2)}`;
			proxy += seg;
			open = false;
		} else {
			trace += open
				? `L${x0} ${y.toFixed(2)}`
				: prev
					? `M${x0} ${prev.y.toFixed(2)}L${x0} ${y.toFixed(2)}`
					: `M${x0} ${y.toFixed(2)}`;
			trace += seg;
			open = true;
		}
		prev = { x: x1, y, lifted };
	}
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
	return { trace, proxy, estimate, saved };
}

export type LevelLine = { state: RawPowerState; watts: number | null; y: number; current: boolean };

// An unknown level is drawn above every known one, never at a guessed value.
const UNKNOWN_LEVEL_AT = 0.88;

// Only levels the window used are drawn: unused ones are clutter (#564).
export function levelLines(levels: PowerLevel[], max: number, current: RawPowerState | null): LevelLine[] {
	return levels
		.filter(l => l.used || l.state === current)
		.map(l => ({
			state: l.state,
			watts: l.watts,
			y: yOf(l.watts ?? max * UNKNOWN_LEVEL_AT, max),
			current: l.state === current,
		}));
}

// The state a reading is priced at when not busy: 0xFF is stored as ACTIVE.
export const pricedState = (raw: RawPowerState | null): RawPowerState | null => (raw === 'ACTIVE' ? 'IDLE' : raw);

export function axisTicks(box: Box, count: number): number[] {
	const out: number[] = [];
	for (let i = 0; i <= count; i++) out.push(box.from + ((box.to - box.from) * i) / count);
	return out;
}

export type Lane = { name: string; bars: Box[]; seconds: number };

// Process lanes: the busiest few names get a lane each, the rest share one.
export function processLanes(items: { name: string; from: number; to: number }[], box: Box, max = 4): Lane[] {
	const byName = new Map<string, Lane>();
	for (const it of items) {
		const from = Math.max(it.from, box.from);
		const to = Math.min(Math.max(it.to, it.from), box.to);
		if (to < from) continue;
		const lane = byName.get(it.name) ?? { name: it.name, bars: [], seconds: 0 };
		lane.bars.push({ from, to });
		lane.seconds += to - from;
		byName.set(it.name, lane);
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
