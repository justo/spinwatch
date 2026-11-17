import {
	POWER_STATES,
	POWER_STATE_BY_KEY,
	UNKNOWN_STATE,
	UNSUPPORTED_STATE,
	isUnreadable,
	isUnsupported,
} from '@spinwatch/shared';
import type { TimelinePowerState, TimelineSegment } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

// A drive's power history as columns (#463). From t[i] the drive is in s[i] until
// t[i+1]; the last state holds until `now`. Before t[0] nothing is known.
export interface StateSeries {
	readonly t: Float64Array;
	readonly s: Uint8Array;
	readonly n: number;
}

export const STATE_KEYS: readonly TimelinePowerState[] = POWER_STATES.map(p => p.key);
const CODE = new Map(STATE_KEYS.map((k, i) => [k, i]));
export const UNKNOWN = CODE.get(UNKNOWN_STATE)!;
const UNSUPPORTED = CODE.get(UNSUPPORTED_STATE)!;

export const codeOf = (key: TimelinePowerState): number => CODE.get(key) ?? UNKNOWN;
export const keyOf = (code: number): TimelinePowerState => STATE_KEYS[code] ?? UNKNOWN_STATE;

export const isAsleep = (s: TimelinePowerState): boolean => POWER_STATE_BY_KEY[s]?.asleep === true;
export const isUnevidenced = (s: TimelinePowerState): boolean =>
	s === UNKNOWN_STATE || isUnreadable(s) || isUnsupported(s);
export const isAwake = (s: TimelinePowerState): boolean =>
	!isUnevidenced(s) && POWER_STATE_BY_KEY[s] !== undefined && !isAsleep(s);

const ASLEEP = Uint8Array.from(STATE_KEYS, k => +isAsleep(k));
const UNEVIDENCED = Uint8Array.from(STATE_KEYS, k => +isUnevidenced(k));
const AWAKE = Uint8Array.from(STATE_KEYS, k => +isAwake(k));
const ORDER = Int16Array.from(STATE_KEYS, k => POWER_STATE_BY_KEY[k]?.order ?? 0);

export const EMPTY_SERIES: StateSeries = { t: new Float64Array(0), s: new Uint8Array(0), n: 0 };

// Appends normalise: a change at the instant of the last one replaces it, and a
// change to the state already held is dropped, so runs are maximal.
export class SeriesBuilder {
	private t: Float64Array;
	private s: Uint8Array;
	private n = 0;

	constructor(capacity = 16) {
		this.t = new Float64Array(Math.max(4, capacity));
		this.s = new Uint8Array(Math.max(4, capacity));
	}

	push(time: number, code: number): void {
		if (this.n === 0 && code === UNKNOWN) return;
		if (this.n > 0) {
			const last = this.t[this.n - 1]!;
			if (time < last) return;
			if (time === last) this.n--;
			if (this.n > 0 && this.s[this.n - 1] === code) return;
		}
		if (this.n === this.t.length) {
			const t = new Float64Array(this.n * 2);
			const s = new Uint8Array(this.n * 2);
			t.set(this.t);
			s.set(this.s);
			this.t = t;
			this.s = s;
		}
		this.t[this.n] = time;
		this.s[this.n] = code;
		this.n++;
	}

	pushSeries(series: StateSeries, upTo = series.n): void {
		for (let i = 0; i < upTo; i++) this.push(series.t[i]!, series.s[i]!);
	}

	build(): StateSeries {
		return this.n === 0 ? EMPTY_SERIES : { t: this.t, s: this.s, n: this.n };
	}
}

// Changes before x (strictly, or at or before with `inclusive`).
function countBefore(series: StateSeries, x: number, inclusive: boolean): number {
	let lo = 0;
	let hi = series.n;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		const t = series.t[mid]!;
		if (t < x || (inclusive && t === x)) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

// Index of the last change at or before x, or -1.
export const indexAt = (series: StateSeries, x: number): number => countBefore(series, x, true) - 1;

const runEnd = (series: StateSeries, i: number, now: number): number => (i + 1 < series.n ? series.t[i + 1]! : now);

// The run containing x. The ongoing run includes `now` itself.
export function segmentAt(series: StateSeries, x: number, now: number): TimelineSegment | null {
	const i = indexAt(series, x);
	if (i < 0) return null;
	const last = i + 1 >= series.n;
	if (x >= (last ? now + 1 : series.t[i + 1]!)) return null;
	return { startedAt: series.t[i]!, endedAt: last ? null : series.t[i + 1]!, state: keyOf(series.s[i]!) };
}

export function stateAt(series: StateSeries, x: number, now: number): TimelinePowerState | null {
	return segmentAt(series, x, now)?.state ?? null;
}

// A live change from SSE supersedes everything from `at` on; the next refetch
// reconciles. A change older than the whole series says nothing about its tail.
export function appendChange(series: StateSeries, at: number, state: TimelinePowerState): StateSeries {
	if (series.n > 0 && at <= series.t[0]!) return series;
	const keep = countBefore(series, at, false);
	const code = codeOf(state);
	if (keep === series.n && keep > 0 && series.s[keep - 1] === code) return series;
	const b = new SeriesBuilder(keep + 1);
	b.pushSeries(series, keep);
	b.push(at, code);
	return b.build();
}

// A pulled drive (#286): nothing is known from `at` on. Everything after it is
// dropped, so a later tile boundary cannot re-open the last state.
export function capAbsence(series: StateSeries, at: number): StateSeries {
	const keep = countBefore(series, at, false);
	const b = new SeriesBuilder(keep + 1);
	b.pushSeries(series, keep);
	b.push(at, UNKNOWN);
	return b.build();
}

// Outside every interval the monitor was not running, so nothing is known there.
export function clipCoverage(series: StateSeries, intervals: readonly (readonly [number, number])[]): StateSeries {
	const spans = mergeIntervals(intervals);
	const b = new SeriesBuilder(series.n + spans.length * 2 + 1);
	let i = 0;
	let held = UNKNOWN;
	let covered = false;
	let k = 0;
	let edgeIsEnd = false;
	const nextEdge = () => (k < spans.length ? (edgeIsEnd ? spans[k]![1] : spans[k]![0]) : Infinity);
	while (i < series.n || k < spans.length) {
		const tc = i < series.n ? series.t[i]! : Infinity;
		const te = nextEdge();
		const at = Math.min(tc, te);
		if (at === Infinity) break;
		while (i < series.n && series.t[i] === at) held = series.s[i++]!;
		while (k < spans.length && nextEdge() === at) {
			covered = !edgeIsEnd;
			if (edgeIsEnd) k++;
			edgeIsEnd = !edgeIsEnd;
		}
		b.push(at, covered ? held : UNKNOWN);
	}
	return b.build();
}

function mergeIntervals(intervals: readonly (readonly [number, number])[]): [number, number][] {
	const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
	const out: [number, number][] = [];
	for (const [a, b] of sorted) {
		const last = out[out.length - 1];
		if (last && a <= last[1]) last[1] = Math.max(last[1], b);
		else out.push([a, b]);
	}
	return out;
}

// One drive's view of a run of tiles (#462), times in ms, codes local.
export interface DiskTile {
	start: number | null;
	t: number[];
	s: number[];
	truncated: boolean;
}

export interface TileRun {
	from: number;
	tileMs: number;
	tiles: readonly (DiskTile | null)[];
	coverage: readonly (readonly [number, number])[];
	// The last tile is live: its last state holds until `now` instead of its end.
	open: boolean;
	absentSince?: number | null;
}

// The drawing rules of #460: each tile opens on its own `start`; a missing tile,
// a null start and the rest of a truncated tile are unknown, never a neighbour's
// state carried across.
export function seriesFromTiles(run: TileRun): StateSeries {
	const b = new SeriesBuilder(64);
	let lastChange = Number.NEGATIVE_INFINITY;
	run.tiles.forEach((tile, k) => {
		const from = run.from + k * run.tileMs;
		if (!tile) return b.push(from, UNKNOWN);
		b.push(from, tile.start ?? UNKNOWN);
		for (let i = 0; i < tile.t.length; i++) b.push(tile.t[i]!, tile.s[i]!);
		if (tile.t.length > 0) lastChange = Math.max(lastChange, tile.t[tile.t.length - 1]!);
		if (tile.truncated && tile.t.length > 0) b.push(tile.t[tile.t.length - 1]! + 1, UNKNOWN);
	});
	const end = run.from + run.tiles.length * run.tileMs;
	if (!run.open) b.push(end, UNKNOWN);
	const series = b.build();
	// Clamped forward of the last observed change, never of a synthetic tile start.
	const capped = run.absentSince == null ? series : capAbsence(series, Math.max(run.absentSince, lastChange));
	// A live tile's coverage runs to its future end (#473); there it means "still
	// watching", so the last run stays open to `now` rather than ending at the tile.
	const coverage = run.open ? run.coverage.map(([a, z]) => [a, z >= end ? Infinity : z] as const) : run.coverage;
	return clipCoverage(capped, coverage);
}

export interface WindowStats {
	asleepPct: number | null; // % of evidenced time asleep; null with no evidence, or an unsupported drive in the window
	wakes: number; // awake runs that start in the window after an asleep one, looking back past unevidenced runs
}

export function windowStats(series: StateSeries, window: TimeWindow, now: number): WindowStats {
	const { start, end } = window;
	const { t, s, n } = series;
	const first = Math.max(0, indexAt(series, start));
	let lastEvidenced = -1;
	for (let j = first - 1; j >= 0; j--) {
		if (!UNEVIDENCED[s[j]!]) {
			lastEvidenced = s[j]!;
			break;
		}
	}
	let asleepMs = 0;
	let evidencedMs = 0;
	let unsupported = false;
	let wakes = 0;
	for (let i = first; i < n && t[i]! < end; i++) {
		const c = s[i]!;
		const a = Math.max(t[i]!, start);
		const b = Math.min(runEnd(series, i, now), end);
		if (b > a && AWAKE[c] && lastEvidenced >= 0 && ASLEEP[lastEvidenced] && t[i]! >= start) wakes++;
		if (!UNEVIDENCED[c]) lastEvidenced = c;
		if (b <= a) continue;
		if (c === UNSUPPORTED) unsupported = true;
		if (UNEVIDENCED[c]) continue;
		evidencedMs += b - a;
		if (ASLEEP[c]) asleepMs += b - a;
	}
	if (unsupported || evidencedMs === 0) return { asleepPct: null, wakes };
	return { asleepPct: Math.round((asleepMs / evidencedMs) * 100), wakes };
}

// Weighted by evidenced time across drives. Null when the window holds none.
export function fleetAsleepPct(list: readonly StateSeries[], window: TimeWindow, now: number): number | null {
	let asleepMs = 0;
	let evidencedMs = 0;
	for (const series of list) {
		for (let i = Math.max(0, indexAt(series, window.start)); i < series.n && series.t[i]! < window.end; i++) {
			const c = series.s[i]!;
			if (UNEVIDENCED[c]) continue;
			const a = Math.max(series.t[i]!, window.start);
			const b = Math.min(runEnd(series, i, now), window.end);
			if (b <= a) continue;
			evidencedMs += b - a;
			if (ASLEEP[c]) asleepMs += b - a;
		}
	}
	return evidencedMs === 0 ? null : Math.round((asleepMs / evidencedMs) * 100);
}

// The pool is as awake as its most-awake member, by POWER_STATES order; ties go
// to the first member. A member whose state is never read could be spinning, so
// the pool is not called asleep while one is present (#356).
export function foldPool(members: readonly StateSeries[]): StateSeries {
	const k = members.length;
	const at = new Int32Array(k);
	const held = new Uint8Array(k).fill(UNKNOWN);
	let total = 0;
	for (const m of members) total += m.n;
	const b = new SeriesBuilder(total + 1);
	for (;;) {
		let next = Infinity;
		for (let m = 0; m < k; m++) {
			const series = members[m]!;
			if (at[m]! < series.n && series.t[at[m]!]! < next) next = series.t[at[m]!]!;
		}
		if (next === Infinity) break;
		let best = UNKNOWN;
		let bestOrder = -1;
		let anyUnsupported = false;
		for (let m = 0; m < k; m++) {
			const series = members[m]!;
			while (at[m]! < series.n && series.t[at[m]!] === next) held[m] = series.s[at[m]++]!;
			const c = held[m]!;
			if (c === UNSUPPORTED) anyUnsupported = true;
			if (ORDER[c]! > bestOrder) {
				bestOrder = ORDER[c]!;
				best = c;
			}
		}
		b.push(next, anyUnsupported && ASLEEP[best] ? UNSUPPORTED : best);
	}
	return b.build();
}

export interface Band {
	x: number;
	w: number;
	state: TimelinePowerState;
}

// Pixel columns, run-length encoded: bounded by width, not data. A run too narrow
// to hold a column midpoint is rescued into the column it centres on, awake winning
// a contested one, so a spin-up never vanishes at a coarse zoom.
export function quantizeBands(series: StateSeries, window: TimeWindow, width: number, now: number): Band[] {
	const w = Math.max(1, Math.floor(width));
	const { start, end } = window;
	const span = end - start;
	if (span <= 0) return [];
	const { t, s, n } = series;
	const cols = new Uint8Array(w);
	let i = -1;
	for (let c = 0; c < w; c++) {
		const x = start + ((c + 0.5) / w) * span;
		while (i + 1 < n && t[i + 1]! <= x) i++;
		cols[c] = i >= 0 && x < runEnd(series, i, now) ? s[i]! : UNKNOWN;
	}
	for (let r = Math.max(0, indexAt(series, start)); r < n && t[r]! < end; r++) {
		const e = runEnd(series, r, now);
		if (e <= start) continue;
		const x0 = ((Math.max(t[r]!, start) - start) / span) * w;
		const x1 = ((Math.min(e, end) - start) / span) * w;
		if (x1 - x0 >= 1) continue;
		const c = Math.min(w - 1, Math.max(0, Math.floor((x0 + x1) / 2)));
		const code = s[r]!;
		if (cols[c] === code || (AWAKE[cols[c]!] && !AWAKE[code])) continue;
		cols[c] = code;
	}
	const bands: Band[] = [];
	let runStart = 0;
	for (let c = 1; c <= w; c++) {
		if (c === w || cols[c] !== cols[runStart]) {
			bands.push({ x: runStart, w: c - runStart, state: keyOf(cols[runStart]!) });
			runStart = c;
		}
	}
	return bands;
}

// For fixtures, previews and tests: segments in, columns out. A gap between
// segments, and the end of a closed list, are unknown.
export function seriesFromSegments(segments: readonly TimelineSegment[]): StateSeries {
	const ordered = [...segments].sort((a, b) => a.startedAt - b.startedAt);
	const b = new SeriesBuilder(ordered.length * 2 + 1);
	ordered.forEach((seg, k) => {
		b.push(seg.startedAt, codeOf(seg.state));
		const next = ordered[k + 1];
		if (seg.endedAt !== null && (!next || next.startedAt > seg.endedAt)) b.push(seg.endedAt, UNKNOWN);
	});
	return b.build();
}

export function seriesToSegments(series: StateSeries): TimelineSegment[] {
	const out: TimelineSegment[] = [];
	for (let i = 0; i < series.n; i++) {
		out.push({
			startedAt: series.t[i]!,
			endedAt: i + 1 < series.n ? series.t[i + 1]! : null,
			state: keyOf(series.s[i]!),
		});
	}
	return out;
}
