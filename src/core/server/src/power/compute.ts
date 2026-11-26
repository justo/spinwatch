import type {
	PowerBin,
	PowerCaveat,
	PowerLevel,
	PowerStateRow,
	PowerTotals,
	RawPowerState,
	Tier,
	TypicalPowerFigures,
} from '@spinwatch/shared';
import { clipIntervals, type Interval } from '../changes/comparison';

// See the `src/power/` row in src/core/server/AGENTS.md.

export type Reading = { at: number; raw: RawPowerState; tier: Tier };

// Measured busy time over [from, to). `fine` chunks are platter_io minutes; the rest
// are hourly rollups, too coarse to place the last IO before a standby.
export type BusyChunk = { from: number; to: number; busyMs: number; measuredSeconds: number; fine: boolean };

export type Wattage = Partial<Record<RawPowerState, number>>;

export type PowerInput = {
	window: Interval;
	now: number;
	readings: Reading[]; // sorted, led by the reading in force at window.from
	priorAwake: Reading | null; // last non-sleep reading before window.from
	covered: Interval[];
	busy: BusyChunk[]; // sorted by from
	wattage: Wattage | null;
	typicalStates?: ReadonlySet<RawPowerState>;
	wakes: number[];
	edges: number[]; // bin edges, edges[0] = window.from, last = window.to
};

export type PowerResult = {
	levels: PowerLevel[];
	totals: PowerTotals;
	states: PowerStateRow[];
	bins: PowerBin[];
};

type Piece = {
	from: number;
	to: number;
	raw: RawPowerState;
	tier: Tier;
	bin: number;
	idx: number;
	busy: number; // seconds assigned from measured io_ticks
	measured: number; // seconds with a busy-time record
};

const awake = (t: Tier) => t === 'spinning' || t === 'low_power';
const len = (x: Interval) => x.to - x.from;

// The state an awake reading is priced as when not busy. ATA 0xFF is "active or
// idle", stored as ACTIVE; with no IO in flight it is idle.
export const baseState = (raw: RawPowerState): RawPowerState => (raw === 'ACTIVE' ? 'IDLE' : raw);

function pieces(input: PowerInput, end: number): Piece[] {
	const { readings, edges } = input;
	const covered = clipIntervals(input.covered, { from: input.window.from, to: end });
	const out: Piece[] = [];
	let firstCovered = 0;
	for (let i = 0; i < readings.length; i++) {
		const r = readings[i]!;
		const from = Math.max(r.at, input.window.from);
		const to = Math.min(readings[i + 1]?.at ?? end, end);
		if (to <= from) continue;
		while (firstCovered < covered.length && covered[firstCovered]!.to <= from) firstCovered++;
		for (let j = firstCovered; j < covered.length && covered[j]!.from < to; j++) {
			const c = covered[j]!;
			const a = Math.max(from, c.from);
			const b = Math.min(to, c.to);
			if (b <= a) continue;
			let bin = Math.max(0, upperBound(edges, a) - 1);
			let at = a;
			while (at < b && bin < edges.length - 1) {
				const stop = Math.min(b, edges[bin + 1]!);
				if (stop > at) out.push({ from: at, to: stop, raw: r.raw, tier: r.tier, bin, idx: 0, busy: 0, measured: 0 });
				at = stop;
				bin++;
			}
		}
	}
	out.forEach((p, i) => {
		p.idx = i;
	});
	return out;
}

// First index whose edge is > t.
function upperBound(xs: number[], t: number): number {
	let lo = 0;
	let hi = xs.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (xs[mid]! <= t) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

// A chunk's busy time goes to the awake pieces it overlaps, never to standby: a
// state is read every poll, so IO between a wake and the next reading lands in
// time still recorded as standby.
function assignBusy(ps: Piece[], chunks: BusyChunk[]): void {
	let start = 0;
	for (const c of chunks) {
		const span = c.to - c.from;
		if (span <= 0) continue;
		while (start < ps.length && ps[start]!.to <= c.from) start++;
		const hits: { p: Piece; ov: number }[] = [];
		let inside = 0;
		for (let i = start; i < ps.length && ps[i]!.from < c.to; i++) {
			const p = ps[i]!;
			const ov = Math.min(p.to, c.to) - Math.max(p.from, c.from);
			if (ov <= 0) continue;
			inside += ov;
			if (!awake(p.tier)) continue;
			hits.push({ p, ov });
			p.measured += Math.min(c.measuredSeconds, span) * (ov / span);
		}
		const awakeSeconds = hits.reduce((s, h) => s + h.ov, 0);
		if (awakeSeconds <= 0) continue;
		// Only the share of the chunk inside the window and coverage: an hourly chunk
		// straddling the window start must not pour its whole hour into the part inside.
		const busy = Math.min((c.busyMs / 1000) * Math.min(1, inside / span), awakeSeconds);
		for (const h of hits) h.p.busy += busy * (h.ov / awakeSeconds);
	}
	for (const p of ps) {
		p.busy = Math.min(p.busy, len(p));
		p.measured = Math.min(p.measured, len(p));
	}
}

// Datasheet wattage, labelled as an estimate wherever it is shown (#565 closed: no
// practical per-drive measurement). With no ACTIVE figure, busy time is priced at the
// reading's own idle wattage and flagged: a lower bound.
type Priced = {
	rows: { as: RawPowerState; seconds: number; wh: number | null; assumed: boolean }[];
	wh: number | null;
};

function price(p: Piece, w: Wattage | null): Priced {
	const seconds = len(p);
	const watt = (s: RawPowerState) => w?.[s] ?? null;
	const rows: Priced['rows'] = [];
	const base = awake(p.tier) ? baseState(p.raw) : p.raw;
	if (awake(p.tier) && p.busy > 0) {
		const a = watt('ACTIVE') ?? watt(base);
		const assumed = watt('ACTIVE') === null;
		rows.push({ as: 'ACTIVE', seconds: p.busy, wh: a === null ? null : (a * p.busy) / 3600, assumed });
	}
	const rest = seconds - (awake(p.tier) ? p.busy : 0);
	if (rest > 0) {
		const b = watt(base);
		rows.push({ as: base, seconds: rest, wh: b === null ? null : (b * rest) / 3600, assumed: false });
	}
	const wh = rows.some(r => r.wh === null) ? null : rows.reduce((s, r) => s + (r.wh ?? 0), 0);
	return { rows, wh };
}

const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

type Period = { from: number; to: number; pieces: Piece[]; replacement: Reading | null };

function standbyPeriods(ps: Piece[], input: PowerInput): Period[] {
	const out: Period[] = [];
	let lastAwake: Reading | null = input.priorAwake;
	let ri = 0;
	for (const p of ps) {
		while (ri < input.readings.length && input.readings[ri]!.at <= p.from) {
			const r = input.readings[ri]!;
			if (awake(r.tier)) lastAwake = r;
			ri++;
		}
		if (p.tier !== 'sleep') continue;
		const prev = out[out.length - 1];
		if (prev && prev.to === p.from) {
			prev.to = p.to;
			prev.pieces.push(p);
		} else out.push({ from: p.from, to: p.to, pieces: [p], replacement: lastAwake });
	}
	return out;
}

// What the standby timer cost before each period: awake time from the last
// measured IO (or the wake) to entering standby, priced against standby.
function timerTail(ps: Piece[], periods: Period[], chunks: BusyChunk[], input: PowerInput): PowerTotals['timer_tail'] {
	const w = input.wattage;
	const fine = chunks.filter(c => c.fine);
	const starts = fine.map(c => c.from);
	let seconds = 0;
	let wh: number | null = 0;
	let count = 0;
	let typical = false;
	for (const period of periods) {
		if (period.from <= input.window.from) continue;
		const first = period.pieces[0]!.idx;
		let i = first - 1;
		let stretchFrom = period.from;
		while (i >= 0 && ps[i]!.to === stretchFrom && awake(ps[i]!.tier)) stretchFrom = ps[i--]!.from;
		if (stretchFrom === period.from) continue;
		let measured = 0;
		let lastBusy: BusyChunk | null = null;
		for (
			let k = Math.max(0, upperBound(starts, stretchFrom) - 1);
			k < fine.length && fine[k]!.from < period.from;
			k++
		) {
			const c = fine[k]!;
			const ov = Math.min(c.to, period.from) - Math.max(c.from, stretchFrom);
			if (ov <= 0) continue;
			measured += c.measuredSeconds * (ov / (c.to - c.from));
			if (c.busyMs > 0) lastBusy = c;
		}
		if (measured < 0.9 * (period.from - stretchFrom)) continue;
		const tailFrom = lastBusy ? Math.min(lastBusy.to, period.from) : stretchFrom;
		const sleepState = period.pieces[0]!.raw;
		const sleepW = w?.[sleepState] ?? null;
		let cost: number | null = 0;
		for (let j = first - 1; j >= 0 && ps[j]!.to > tailFrom; j--) {
			const p = ps[j]!;
			const ov = Math.min(p.to, period.from) - Math.max(p.from, tailFrom);
			const idle = baseState(p.raw);
			const pw = w?.[idle] ?? null;
			if (ov > 0) typical ||= !!(input.typicalStates?.has(idle) || input.typicalStates?.has(sleepState));
			cost = pw === null || sleepW === null ? null : add(cost, ((pw - sleepW) * ov) / 3600);
		}
		seconds += period.from - tailFrom;
		wh = add(wh, cost);
		count++;
	}
	return count === 0 ? null : { seconds, wh, periods: count, ...(wh !== null && typical ? { typical: true } : {}) };
}

function baseline(replaced: Map<RawPowerState, number>, input: PowerInput): PowerTotals['baseline'] {
	const top = [...replaced.entries()].sort((a, b) => b[1] - a[1])[0];
	if (!top) return null;
	const [state] = top;
	return {
		state,
		watts: input.wattage?.[state] ?? null,
		...(input.typicalStates?.has(state) ? { typical: true } : {}),
	};
}

export function computePower(input: PowerInput): PowerResult {
	const end = Math.min(input.window.to, Math.max(input.window.from, input.now));
	const w = input.wattage && Object.keys(input.wattage).length > 0 ? input.wattage : null;
	const ps = pieces(input, end);
	assignBusy(ps, input.busy);

	const nBins = Math.max(0, input.edges.length - 1);
	const bins: PowerBin[] = Array.from({ length: nBins }, (_, i) => ({
		from: input.edges[i]!,
		to: input.edges[i + 1]!,
		seconds: { busy: 0, awake: 0, low_power: 0, standby: 0, unobserved: 0 },
		used_wh: 0,
		no_standby_wh: 0,
		avg_w: null,
		no_standby_avg_w: null,
		wakes: 0,
		by_state: {},
	}));
	const binObserved = new Array<number>(nBins).fill(0);
	const rowMap = new Map<string, PowerStateRow>();
	const unpriced = new Set<RawPowerState>();
	let assumedActive = false;
	let used: number | null = 0;
	let observed = 0;
	let busyTotal = 0;
	let unmeasuredAwake = 0;

	for (const p of ps) {
		// unreadable and unsupported say nothing about the drive's power state.
		if (!awake(p.tier) && p.tier !== 'sleep') continue;
		const b = bins[p.bin]!;
		const s = len(p);
		observed += s;
		binObserved[p.bin]! += s;
		if (p.tier === 'sleep') b.seconds.standby += s;
		else {
			b.seconds.busy += p.busy;
			busyTotal += p.busy;
			unmeasuredAwake += s - p.measured;
			if (p.tier === 'low_power') b.seconds.low_power += s - p.busy;
			else b.seconds.awake += s - p.busy;
		}
		const priced = price(p, w);
		for (const r of priced.rows) {
			const wattageState = r.assumed ? baseState(p.raw) : r.as;
			const typical = r.wh !== null && input.typicalStates?.has(wattageState);
			if (typical) {
				const figures = (b.typical ??= {});
				figures.used = true;
				if (p.tier !== 'sleep') figures.no_standby = true;
			}
			b.by_state[r.as] = (b.by_state[r.as] ?? 0) + r.seconds;
			const key = `${p.raw}|${r.as}`;
			const row: PowerStateRow = rowMap.get(key) ?? {
				reading: p.raw,
				priced_as: r.as,
				tier: r.as === 'ACTIVE' ? ('spinning' as Tier) : p.tier,
				split: r.as !== p.raw,
				assumed: r.assumed,
				seconds: 0,
				watts: w?.[wattageState] ?? null,
				...(typical ? { typical: true } : {}),
				wh: 0,
			};
			row.seconds += r.seconds;
			row.wh = add(row.wh, r.wh);
			if (r.wh === null) unpriced.add(r.as);
			if (r.assumed && r.wh !== null) assumedActive = true;
			rowMap.set(key, row);
		}
		used = add(used, priced.wh);
		b.used_wh = add(b.used_wh, priced.wh);
	}

	const periods = standbyPeriods(ps, input);
	let saved: number | null = 0;
	let standbySeconds = 0;
	const binSaved = new Array<number | null>(nBins).fill(0);
	const replaced = new Map<RawPowerState, number>();
	for (const period of periods) {
		const state = period.replacement && awake(period.replacement.tier) ? baseState(period.replacement.raw) : null;
		const replW = state === null ? null : (w?.[state] ?? null);
		const typicalReplacement = state !== null && input.typicalStates?.has(state);
		if (state !== null) replaced.set(state, (replaced.get(state) ?? 0) + len(period));
		for (const p of period.pieces) {
			standbySeconds += len(p);
			const sleepW = w?.[p.raw] ?? null;
			const v = replW === null || sleepW === null ? null : ((replW - sleepW) * len(p)) / 3600;
			saved = add(saved, v);
			binSaved[p.bin] = add(binSaved[p.bin]!, v);
			if (v !== null && (typicalReplacement || input.typicalStates?.has(p.raw))) {
				const figures = (bins[p.bin]!.typical ??= {});
				figures.saved = true;
				if (typicalReplacement) figures.no_standby = true;
			}
		}
	}

	const typical: TypicalPowerFigures = {};
	for (let i = 0; i < nBins; i++) {
		const b = bins[i]!;
		const span = Math.max(0, Math.min(b.to, end) - b.from);
		b.seconds.unobserved = Math.max(0, span - binObserved[i]!);
		b.no_standby_wh = add(b.used_wh, binSaved[i]!);
		const hours = binObserved[i]! / 3600;
		b.avg_w = b.used_wh === null || hours === 0 ? null : b.used_wh / hours;
		b.no_standby_avg_w = b.no_standby_wh === null || hours === 0 ? null : b.no_standby_wh / hours;
		if (used !== null && b.typical?.used) typical.used = true;
		if (saved !== null && b.typical?.saved) typical.saved = true;
		if (used !== null && saved !== null && b.typical?.no_standby) typical.no_standby = true;
		if (hours === 0) {
			b.used_wh = null;
			b.no_standby_wh = null;
		}
	}
	const inWindow = input.wakes.filter(t => t >= input.window.from && t < input.window.to);
	for (const t of inWindow) {
		const i = upperBound(input.edges, t) - 1;
		if (i >= 0 && i < nBins) bins[i]!.wakes++;
	}

	const caveats: PowerCaveat[] = [];
	if (!w) caveats.push('no_profile');
	else if (unpriced.size > 0) caveats.push('unpriced_state');
	if (w && assumedActive) caveats.push('active_assumed_idle');
	if (unmeasuredAwake > 300) caveats.push('busy_unmeasured');
	const noStandby = add(used, saved);
	const states = [...rowMap.values()].sort((a, b) => b.seconds - a.seconds);
	const usedStates = new Set(states.filter(r => r.seconds > 0).map(r => r.priced_as));

	return {
		levels: w
			? [
					// Used states with no figure, ACTIVE included when busy time was priced at idle.
					...[...new Set<RawPowerState>([...(assumedActive ? (['ACTIVE'] as RawPowerState[]) : []), ...unpriced])].map(
						state => ({ state, watts: null, used: true }),
					),
					...(Object.entries(w) as [RawPowerState, number][])
						.map(([state, watts]) => ({ state, watts, used: usedStates.has(state) }))
						.sort((a, b) => b.watts - a.watts),
				]
			: [],
		totals: {
			observed_seconds: observed,
			unobserved_seconds: Math.max(0, end - input.window.from - observed),
			busy_seconds: busyTotal,
			standby_seconds: standbySeconds,
			standby_periods: periods.length,
			longest_standby_seconds: periods.length ? periods.reduce((max, p) => Math.max(max, len(p)), 0) : null,
			wakes: inWindow.length,
			used_wh: w && observed > 0 ? used : null,
			no_standby_wh: w && observed > 0 ? noStandby : null,
			saved_wh: w && observed > 0 ? saved : null,
			saved_pct: w && noStandby && saved !== null ? saved / noStandby : null,
			avg_w: w && used !== null && observed > 0 ? used / (observed / 3600) : null,
			timer_tail: timerTail(ps, periods, input.busy, input),
			baseline: baseline(replaced, input),
			...(Object.keys(typical).length > 0 ? { typical } : {}),
			unpriced: [...unpriced],
			caveats,
		},
		states,
		bins,
	};
}
