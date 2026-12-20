import { MIN, PRESETS } from './timeWindow';

// Epoch-ms time formatting for axis ticks, the range strip, and tooltips. Labels
// render in the viewer's local zone; the 12/24h choice comes from useTimeFormat.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');

export const fmtDay = (t: number): string => {
	const d = new Date(t);
	return `${MONTHS[d.getMonth()]} ${p2(d.getDate())}`;
};

export const fmtClock = (t: number, hour12: boolean): string =>
	new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12 });

export const fmtClockSeconds = (t: number, hour12: boolean): string =>
	new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12 });

export const fmtDateTime = (t: number, hour12: boolean): string => `${fmtDay(t)} · ${fmtClock(t, hour12)}`;

// Compact, human duration: 12s · 42m · 3h · 7h 20m · 2d · 2d 5h.
export function fmtDur(ms: number | null): string {
	if (ms == null) return '—';
	if (ms < 59_500) return `${Math.max(0, Math.round(ms / 1000))}s`;
	const mins = Math.round(ms / MIN);
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	if (h < 24) return m ? `${h}h ${p2(m)}m` : `${h}h`;
	const d = Math.floor(h / 24);
	const hh = h % 24;
	return hh ? `${d}d ${hh}h` : `${d}d`;
}

// A preset span is named the way the zoom control names it (24h, not 1d).
export function spanLabel(span: number): string {
	return PRESETS.find(p => Math.abs(p.span - span) < 60_000)?.key ?? fmtDur(span);
}
