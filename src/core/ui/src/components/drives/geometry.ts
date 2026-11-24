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

// Power states from the highest draw to the lowest, for placing a level the
// datasheet gives no figure for: by order among the known ones, never by value.
export const POWER_ORDER: RawPowerState[] = [
	'ACTIVE',
	'IDLE',
	'IDLE_A',
	'IDLE_B',
	'IDLE_C',
	'STANDBY_Y',
	'STANDBY',
	'STANDBY_Z',
	'SLEEP',
];

const rank = (s: RawPowerState) => {
	const i = POWER_ORDER.indexOf(s);
	return i < 0 ? POWER_ORDER.length : i;
};

// Where an unknown ACTIVE is drawn: this multiple of the drive's top idle level.
// The median ACTIVE/IDLE across the 389 hdddb datasheets listing both (p10 1.13,
// p90 1.93; Seagate, most of the models without one, 1.42). Placement only: no
// energy figure uses it.
export const ACTIVE_OVER_IDLE = 1.5;

// The known level an unknown ACTIVE is drawn relative to: the highest awake one.
function idleRef(levels: PowerLevel[]): number | null {
	const awake = levels
		.filter(l => l.watts !== null && l.state !== 'ACTIVE' && rank(l.state) <= rank('IDLE_C'))
		.sort((a, b) => rank(a.state) - rank(b.state));
	return awake[0]?.watts ?? null;
}

const activeGuess = (levels: PowerLevel[]) => {
	const ref = idleRef(levels);
	return levels.some(l => l.state === 'ACTIVE' && l.used && l.watts === null) && ref !== null
		? ref * ACTIVE_OVER_IDLE
		: null;
};

const shown = (levels: PowerLevel[], current: RawPowerState | null) =>
	levels.filter(l => l.used || l.state === current).sort((a, b) => rank(a.state) - rank(b.state));

export function drawScale(bins: PowerBin[], levels: PowerLevel[]): number {
	const values = bins.flatMap(b => [b.avg_w ?? 0, b.no_standby_avg_w ?? 0]);
	const used = levels.filter(l => l.used);
	const known = used.filter(l => l.watts !== null);
	const guess = activeGuess(levels);
	const top = Math.max(1, ...values, ...known.map(l => l.watts as number), guess ?? 0);
	// Headroom when an unknown level ranks above every known one and has no ratio to sit at.
	const topRank = Math.min(...known.map(l => rank(l.state)));
	const unknownOnTop = used.some(
		l => l.watts === null && (known.length === 0 || rank(l.state) < topRank) && !(l.state === 'ACTIVE' && guess),
	);
	return top * (unknownOnTop ? 1.35 : 1.08);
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

export type LevelLine = { state: RawPowerState; watts: number | null; y: number; current: boolean };

// Known levels sit at their watts. A run of unknown ones is spread evenly between
// the known levels either side of it in POWER_ORDER: above the highest known
// level, up into the headroom; below the lowest, down toward 0 W.
export function levelLines(levels: PowerLevel[], max: number, current: RawPowerState | null): LevelLine[] {
	const list = shown(levels, current);
	const guess = activeGuess(levels);
	const ys = list.map(l =>
		l.watts !== null ? yOf(l.watts, max) : l.state === 'ACTIVE' && guess !== null ? yOf(guess, max) : null,
	);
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
	return list.map((l, i) => ({ state: l.state, watts: l.watts, y: ys[i]!, current: l.state === current }));
}

// One solid line. A bin's height is the time-weighted mix of the levels it spent
// time at, so a state with no figure pulls the line toward its "?" level the same
// way a known one does. Where every state is known this is exactly the bin's
// estimated watts; elsewhere the height is position only, and the W stays priced.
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
