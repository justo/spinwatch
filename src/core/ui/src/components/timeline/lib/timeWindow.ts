export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

// Zoom span clamps: don't let a wheel-zoom shrink below 5 minutes or grow past
// 90 days. Presets span 1H…30D; these give headroom on both ends.
export const MIN_SPAN = 5 * MIN;
export const MAX_SPAN = 90 * DAY;

export interface TimeWindow {
	start: number;
	end: number;
} // epoch ms

export interface TimeScale {
	width: number;
	span: number;
	xOf(t: number): number;
	timeAt(px: number): number;
}

export function makeScale(window: TimeWindow, width: number): TimeScale {
	const span = window.end - window.start;
	return {
		width,
		span,
		xOf: t => {
			const x = ((t - window.start) / span) * width;
			return x < 0 ? 0 : x > width ? width : x;
		},
		timeAt: px => window.start + (px / width) * span,
	};
}

// Cursor-anchored zoom. factor < 1 zooms in (span shrinks), > 1 zooms out.
// cursorT keeps its relative position in the window; the span is clamped to
// [limits.min, limits.max].
export function zoomWindow(
	window: TimeWindow,
	cursorT: number,
	factor: number,
	limits: { min: number; max: number },
): TimeWindow {
	const span = window.end - window.start;
	const newSpan = Math.max(limits.min, Math.min(limits.max, span * factor));
	const f = (cursorT - window.start) / span;
	const start = cursorT - f * newSpan;
	return { start, end: start + newSpan };
}

// Expand a window by `factor` of its span on each side. Used to render track
// content wider than the viewport so a transform-based pan/zoom never exposes
// blank edges before the committed window re-renders.
export function overscanWindow(window: TimeWindow, factor: number): TimeWindow {
	const margin = (window.end - window.start) * factor;
	return { start: window.start - margin, end: window.end + margin };
}

// Pan by a pixel delta. Dragging content right (dxPx > 0) moves the window
// earlier; span is preserved.
export function panWindow(window: TimeWindow, dxPx: number, width: number): TimeWindow {
	const span = window.end - window.start;
	const dt = (dxPx / width) * span;
	return { start: window.start - dt, end: window.end - dt };
}

export interface Preset {
	key: string;
	label: string;
	span: number;
}
export const PRESETS: Preset[] = [
	{ key: '30d', label: '30D', span: 30 * DAY },
	{ key: '7d', label: '7D', span: 7 * DAY },
	{ key: '24h', label: '24H', span: 24 * HOUR },
	{ key: '6h', label: '6H', span: 6 * HOUR },
	{ key: '1h', label: '1H', span: HOUR },
];

// A preset span anchored on `now`. An unknown key falls back to 24H.
export function presetWindow(key: string, now: number): TimeWindow {
	const p = PRESETS.find(x => x.key === key) ?? PRESETS[2];
	return { start: now - p.span, end: now };
}

const TICK_STEPS = [
	MIN,
	2 * MIN,
	5 * MIN,
	10 * MIN,
	15 * MIN,
	30 * MIN,
	HOUR,
	2 * HOUR,
	3 * HOUR,
	6 * HOUR,
	12 * HOUR,
	DAY,
	2 * DAY,
	7 * DAY,
];

export function chooseStep(span: number, target = 6): number {
	const ideal = span / target;
	for (const s of TICK_STEPS) if (s >= ideal) return s;
	return TICK_STEPS[TICK_STEPS.length - 1];
}

export interface AxisTick {
	t: number;
	major: boolean;
} // labels formatted by the component

// Aligned to the viewer's local clock, not UTC: a 6h step lands on 00/06/12/18
// local, days on local midnight, and half-hour zones get whole local hours (#528).
export function axisTicks(start: number, end: number, target = 6): AxisTick[] {
	return ticksAtStep(start, end, chooseStep(end - start, target));
}

function ticksAtStep(start: number, end: number, step: number): AxisTick[] {
	if (Number.isNaN(new Date(start).getTime()) || Number.isNaN(new Date(end).getTime()) || end < start) return [];
	const ticks: AxisTick[] = [];
	const first = new Date(start);
	const [y, m, d0] = [first.getFullYear(), first.getMonth(), first.getDate()];
	const dayStep = step >= DAY ? step / DAY : 0;
	const stepSeconds = step / 1000;
	const perDay = dayStep ? 1 : DAY / step;
	for (let day = 0; ; day++) {
		const midnight = new Date(y, m, d0 + day).getTime();
		if (midnight > end) break;
		if (dayStep && (localDayNumber(new Date(midnight)) + (dayStep === 7 ? SUNDAY_OFFSET : 0)) % dayStep !== 0) continue;
		// Skip to the first step at or after start rather than building a day's worth of Dates.
		// The margin covers a DST shift moving that day's wall clock against `step`.
		const k0 =
			day === 0 && !dayStep ? Math.max(0, Math.floor((start - midnight) / step) - Math.ceil(HOUR / step) - 1) : 0;
		for (let k = k0; k < perDay; k++) {
			// Built from fields, not setMinutes on midnight: where DST skips 00:00 midnight is 01:00.
			const t = dayStep ? midnight : new Date(y, m, d0 + day, 0, 0, k * stepSeconds).getTime();
			if (t > end) break;
			if (t >= start && (ticks.length === 0 || t > ticks[ticks.length - 1].t)) {
				ticks.push({ t, major: k === 0 });
			}
		}
	}
	return ticks;
}

// Day 0 (1970-01-01) was a Thursday; this shifts weekly ticks onto Sundays.
const SUNDAY_OFFSET = 4;

// Days since the epoch on the local calendar, so multi-day steps stay put as the window pans.
function localDayNumber(d: Date): number {
	return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
}

// Finest recorded interval (platter I/O buckets). The ruler may mark finer time; the grid never does.
export const RESOLUTION_MS = MIN;

export function axisTarget(width: number): number {
	return Math.max(4, Math.round(width / 110));
}

const SEC = 1000;
const MINOR_STEPS = [
	10 * SEC,
	15 * SEC,
	30 * SEC,
	MIN,
	5 * MIN,
	10 * MIN,
	15 * MIN,
	30 * MIN,
	HOUR,
	3 * HOUR,
	6 * HOUR,
	DAY,
];
const MINOR_MIN_PX = 6;

export interface RulerMark {
	t: number;
	level: 0 | 1 | 2; // labelled tick, half step, minor
}

// The axis ruler's marks: the labelled ticks plus the largest even subdivision
// still MINOR_MIN_PX apart. The axis and the future grid both draw from this.
export function rulerMarks(start: number, end: number, width: number): RulerMark[] {
	const span = end - start;
	if (span <= 0 || width <= 0) return [];
	const target = axisTarget(width);
	const step = chooseStep(span, target);
	const ticks = ticksAtStep(start, end, step);
	const out: RulerMark[] = ticks.map(tk => ({ t: tk.t, level: 0 }));
	// Sub-minute marks only once labels are a minute apart, so they never crowd a coarser ruler.
	const minor = MINOR_STEPS.find(
		c => c < step && step % c === 0 && (c >= MIN || step <= MIN) && (c * width) / span >= MINOR_MIN_PX,
	);
	if (!minor || ticks.length === 0) return out;
	const labelled = new Set(ticks.map(tick => tick.t));
	const wallTime = (t: number) => t - new Date(t).getTimezoneOffset() * MIN;
	const anchor = wallTime(ticks[0].t);
	for (const { t } of ticksAtStep(start, end, minor)) {
		if (labelled.has(t)) continue;
		const off = (((wallTime(t) - anchor) % step) + step) % step;
		out.push({ t, level: off === step / 2 ? 1 : 2 });
	}
	return out;
}
