import { PENDING_MS, type PlatterIoResponse, type PlatterIoStep } from '@spinwatch/shared';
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
	bucketMs: number;
	recordedTo: number | null; // epoch ms the newest recorded bucket ends, any drive
	points: PlatterIoPoint[];
}

export const EMPTY_PLATTER_IO: PlatterIoData = { stepMs: 60_000, bucketMs: 60_000, recordedTo: null, points: [] };

export function toPlatterIoData(res: Omit<PlatterIoResponse, 'disks'>, steps: PlatterIoStep[]): PlatterIoData {
	return {
		stepMs: res.step_seconds * 1000,
		bucketMs: res.bucket_seconds * 1000,
		recordedTo: typeof res.recorded_to === 'number' ? res.recorded_to * 1000 : null,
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

// Below this share of a column measured, it is drawn as not sampled: idle is a
// claim, and a column mostly unmeasured cannot make it.
export const MEASURED_COVERAGE = 0.5;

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
	native?: boolean;
}

const SECTOR_BYTES = 512;

// Columns of `bucketPx`, like the sparkline, so the mark count is bounded by
// width. Each step's counts and coverage are spread by time overlap, so a step
// straddling the window edge gives the visible columns only their share.
export function platterLayout(
	data: PlatterIoData,
	window: TimeWindow,
	width: number,
	now: number,
	bucketPx = 3,
): PlatterLayout {
	const w = Math.max(1, Math.floor(width));
	const span = window.end - window.start;
	if (span <= 0) return { runs: [], bars: [] };
	// Once a step is wider than two columns, columns are the steps themselves: each
	// recorded interval draws as one flat block and nothing is resampled inside it.
	const native = data.stepMs > 0 && (data.stepMs / span) * w >= 2 * bucketPx;
	const colMs = native ? data.stepMs : span / Math.max(1, Math.floor(w / bucketPx));
	const phase = native && data.points.length > 0 ? data.points[0]!.at % colMs : 0;
	const origin = native ? phase + Math.floor((window.start - phase) / colMs) * colMs : window.start;
	const cols = Math.max(1, Math.ceil((window.end - origin) / colMs - 1e-9));
	const xAt = (t: number) => Math.min(w, Math.max(0, ((t - window.start) / span) * w));
	const recordedTo = data.recordedTo;
	const pending = recordedTo !== null && now - recordedTo <= PENDING_MS;
	const paintEnd = Math.min(window.end, now, pending ? recordedTo : now);
	if (paintEnd <= window.start) return { runs: [], bars: [] };
	const lastCol = Math.min(cols - 1, Math.ceil((paintEnd - origin) / colMs) - 1);

	const covered = new Array<number>(cols).fill(0);
	const reads = new Array<number>(cols).fill(0);
	const writes = new Array<number>(cols).fill(0);
	const sr = new Array<number>(cols).fill(0);
	const sw = new Array<number>(cols).fill(0);

	for (const p of data.points) {
		// At the live edge a step is only as long as what has been recorded of it.
		const end = recordedTo === null ? p.at + data.stepMs : Math.min(p.at + data.stepMs, Math.max(p.at, recordedTo));
		const stepLen = end - p.at;
		if (stepLen <= 0 || end <= window.start || p.at >= paintEnd) continue;
		const coverage = Math.min(1, (p.measured * data.bucketMs) / stepLen);
		const c0 = Math.max(0, Math.floor((p.at - origin) / colMs));
		const c1 = Math.min(lastCol, Math.floor((end - 1 - origin) / colMs));
		for (let c = c0; c <= c1; c++) {
			const colStart = origin + c * colMs;
			const overlap = Math.min(colStart + colMs, end) - Math.max(colStart, p.at);
			if (overlap <= 0) continue;
			const share = overlap / stepLen;
			covered[c] += overlap * coverage;
			reads[c] += p.reads * share;
			writes[c] += p.writes * share;
			sr[c] += p.sectorsRead * share;
			sw[c] += p.sectorsWritten * share;
		}
	}

	const weight = (c: number) => sr[c]! + sw[c]! + reads[c]! + writes[c]!;
	let max = 0;
	for (let c = 0; c <= lastCol; c++) max = Math.max(max, weight(c));

	const runs: PlatterRun[] = [];
	const bars: PlatterBar[] = [];
	for (let c = 0; c <= lastCol; c++) {
		const colStart = origin + c * colMs;
		const lo = Math.max(colStart, window.start);
		const hi = Math.min(colStart + colMs, paintEnd);
		if (hi <= lo) continue;
		const measured = covered[c]! / (hi - lo) >= MEASURED_COVERAGE;
		const x = xAt(lo);
		const cw = xAt(hi) - x;
		const prev = runs[runs.length - 1];
		if (!native && prev && prev.measured === measured) prev.w += cw;
		else runs.push({ x, w: cw, measured });

		const wt = weight(c);
		if (wt <= 0) continue;
		const sectors = sr[c]! + sw[c]!;
		bars.push({
			x,
			w: cw,
			// Floored so a single completed request is never invisible.
			h: Math.max(0.25, Math.log1p(wt) / Math.log1p(max)),
			writeShare: sectors > 0 ? sw[c]! / sectors : writes[c]! / (reads[c]! + writes[c]!),
			reads: Math.round(reads[c]!),
			writes: Math.round(writes[c]!),
			bytes: Math.round(sectors * SECTOR_BYTES),
		});
	}
	return { runs, bars, native };
}
