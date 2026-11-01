import type { PlatterIoStep } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

// One drive's platter I/O as the lane reads it, in epoch ms (#402).
export interface PlatterIoPoint {
	at: number;
	reads: number;
	writes: number;
	sectorsRead: number;
	sectorsWritten: number;
	measured: number;
	reset: number;
}

export interface PlatterIoData {
	stepMs: number;
	points: PlatterIoPoint[];
}

export const EMPTY_PLATTER_IO: PlatterIoData = { stepMs: 60_000, points: [] };

export function toPlatterIoData(stepSeconds: number, steps: PlatterIoStep[]): PlatterIoData {
	return {
		stepMs: stepSeconds * 1000,
		points: steps.map(s => ({
			at: s.at * 1000,
			reads: s.reads,
			writes: s.writes,
			sectorsRead: s.sectors_read,
			sectorsWritten: s.sectors_written,
			measured: s.measured,
			reset: s.reset,
		})),
	};
}

// A run of columns the lane paints as one block: measured (idle or busy beneath
// the bars) or not sampled. A reset alone is not a measurement.
export interface PlatterRun {
	x: number;
	w: number;
	measured: boolean;
}

export interface PlatterBar {
	x: number;
	w: number;
	h: number; // 0..1, log-scaled against the window's busiest column
	writeShare: number; // 0..1 of the bar that is writes
	reads: number;
	writes: number;
	bytes: number;
}

export interface PlatterLayout {
	runs: PlatterRun[];
	bars: PlatterBar[];
}

const SECTOR_BYTES = 512;

// Columns of `bucketPx`, like the sparkline, so the mark count is bounded by
// width. Nothing is painted past `now`. Pure → unit-tested without a DOM.
export function platterLayout(
	data: PlatterIoData,
	window: TimeWindow,
	width: number,
	now: number,
	bucketPx = 3,
): PlatterLayout {
	const w = Math.max(1, Math.floor(width));
	const cols = Math.max(1, Math.floor(w / bucketPx));
	const span = window.end - window.start;
	if (span <= 0) return { runs: [], bars: [] };
	const colW = w / cols;
	const colOf = (t: number) => Math.floor(((t - window.start) / span) * cols);

	const measured = new Array<number>(cols).fill(0);
	const reads = new Array<number>(cols).fill(0);
	const writes = new Array<number>(cols).fill(0);
	const sr = new Array<number>(cols).fill(0);
	const sw = new Array<number>(cols).fill(0);

	for (const p of data.points) {
		const end = p.at + data.stepMs;
		if (end <= window.start || p.at >= window.end) continue;
		const c0 = Math.max(0, colOf(p.at));
		const c1 = Math.min(cols - 1, colOf(Math.min(end, window.end) - 1));
		for (let c = c0; c <= c1; c++) {
			measured[c] += p.measured;
			// A step wider than a column is spread across the columns it covers.
			const share = 1 / (c1 - c0 + 1);
			reads[c] += p.reads * share;
			writes[c] += p.writes * share;
			sr[c] += p.sectorsRead * share;
			sw[c] += p.sectorsWritten * share;
		}
	}

	const lastCol = Math.min(cols - 1, colOf(now));
	const weight = (c: number) => sr[c]! + sw[c]! + reads[c]! + writes[c]!;
	let max = 0;
	for (let c = 0; c <= lastCol; c++) max = Math.max(max, weight(c));

	const runs: PlatterRun[] = [];
	const bars: PlatterBar[] = [];
	for (let c = 0; c <= lastCol; c++) {
		const isMeasured = measured[c]! > 0;
		const prev = runs[runs.length - 1];
		if (prev && prev.measured === isMeasured) prev.w += colW;
		else runs.push({ x: c * colW, w: colW, measured: isMeasured });

		const wt = weight(c);
		if (!isMeasured || wt <= 0) continue;
		const sectors = sr[c]! + sw[c]!;
		bars.push({
			x: c * colW,
			w: colW,
			// Floored so a single completed request is never invisible.
			h: Math.max(0.25, Math.log1p(wt) / Math.log1p(max)),
			writeShare: sectors > 0 ? sw[c]! / sectors : writes[c]! / (reads[c]! + writes[c]!),
			reads: Math.round(reads[c]!),
			writes: Math.round(writes[c]!),
			bytes: Math.round(sectors * SECTOR_BYTES),
		});
	}
	return { runs, bars };
}
