import type { PowerCaveat } from '@spinwatch/shared';
import { fmtDay } from '../timeline/lib/format';

export type DriveRange = 'day' | 'month' | 'year' | 'all';

export const RANGES: { key: DriveRange; label: string }[] = [
	{ key: 'day', label: 'Last 24 h' },
	{ key: 'month', label: 'Month' },
	{ key: 'year', label: 'Year' },
	{ key: 'all', label: 'All time' },
];

export const RANGE_PARAMS: Record<DriveRange, string> = { day: '24h', month: '30d', year: '365d', all: 'all' };

export function presetRange(value: string | null, fallback: DriveRange = 'day'): DriveRange {
	return RANGES.find(({ key }) => key === value || RANGE_PARAMS[key] === value)?.key ?? fallback;
}

export function powerPath(id?: number | string): string {
	return id === undefined ? '/power' : `/power/drives/${id}`;
}

const DAY = 86_400;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/;
const longDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export type PowerWindow = { from: number; to: number; label: string };

export function dateKey(seconds: number): string {
	const date = new Date(seconds * 1000);
	return [
		String(date.getFullYear()).padStart(4, '0'),
		String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0'),
	].join('-');
}

function calendarDate(value: string): Date | null {
	if (!DATE.test(value)) return null;
	const date = new Date(`${value}T00:00:00Z`);
	return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? date : null;
}

export function shiftDate(value: string, days: number): string {
	const date = calendarDate(value);
	if (!date) return '';
	date.setUTCDate(date.getUTCDate() + days);
	return date.toISOString().slice(0, 10);
}

function boundary(value: string): number {
	if (!calendarDate(value.slice(0, 10))) return NaN;
	if (DATE.test(value)) return new Date(`${value}T00:00:00`).getTime() / 1000;
	if (!TIMESTAMP.test(value) || value.slice(11, 13) === '24') return NaN;
	return Date.parse(value) / 1000;
}

export function parsePowerWindow(fromValue: string, toValue: string): PowerWindow | null {
	const from = boundary(fromValue);
	const to = boundary(toValue);
	if (!(from >= 0 && to > from)) return null;

	const datesOnly = DATE.test(fromValue) && DATE.test(toValue);
	const format = datesOnly ? longDate : dateTime;
	const end = datesOnly ? to - 1 : to;
	return { from, to, label: format.formatRange(from * 1000, end * 1000) };
}

export function windowRange(window: PowerWindow): DriveRange {
	return window.to - window.from <= 26 * 3600 ? 'day' : 'month';
}

function daysBack(sec: number, days: number): number {
	const d = new Date(sec * 1000);
	d.setDate(d.getDate() - (days - 1));
	d.setHours(0, 0, 0, 0);
	return Math.floor(d.getTime() / 1000);
}

export function viewerTimeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	} catch {
		return 'UTC';
	}
}

// Day is the last 24h at 1-minute bins; Month and Year are today and the 29 or 364
// local days before it; All time starts at the drive's first reading. All but Day bin by local day.
export function rangeQuery(
	range: DriveRange,
	now: number,
	window?: PowerWindow,
): { from: string; to: string; bin: string; tz?: string } {
	const to = String(now);
	if (range === 'day') return { from: String(window?.from ?? now - DAY), to, bin: '60' };
	const from = window
		? String(window.from)
		: range === 'all'
			? 'all'
			: String(daysBack(now, range === 'month' ? 30 : 365));
	return { from, to, bin: 'day', tz: viewerTimeZone() };
}

// The bounds a list asks for; a preset runs to now, so a wake arriving later still belongs.
export function listWindow(range: DriveRange, now: number, window?: PowerWindow): { from?: number; to?: number } {
	if (window) return { from: window.from, to: window.to };
	return range === 'all' ? {} : { from: Number(rangeQuery(range, now).from) };
}

export function fleetQuery(range: DriveRange, now: number) {
	const { from, to } = rangeQuery(range, now);
	return { from, to };
}

export function rangeLabel(range: DriveRange, from: number | null): string {
	if (range === 'day') return 'last 24 h';
	if (range === 'month') return 'last 30 days';
	if (range === 'year') return 'last 365 days';
	return from === null ? 'all time' : `all time · since ${fmtDay(from * 1000)}`;
}

export function rangeShort(range: DriveRange): string {
	return { day: '24 h', month: '30 days', year: '365 days', all: 'all time' }[range];
}

export function fmtEnergy(wh: number | null): string {
	if (wh === null) return '—';
	const abs = Math.abs(wh);
	if (abs >= 1000) return `${(wh / 1000).toFixed(abs >= 10_000 ? 1 : 2)} kWh`;
	if (abs >= 10) return `${Math.round(wh)} Wh`;
	return `${wh.toFixed(1)} Wh`;
}

export function fmtWatts(w: number | null): string {
	return w === null ? '—' : `${w.toFixed(1)} W`;
}

export function fmtPct(share: number | null): string {
	return share === null ? '—' : `${Math.round(share * 100)}%`;
}

export const CAVEAT_TEXT: Record<PowerCaveat, string> = {
	no_profile: 'The drive database has no power figures for this model.',
	unpriced_state: 'Time in a state the drive database has no power figure for. Totals that include it are not shown.',
	busy_unmeasured: 'Part of the awake time has no busy-time record and is priced as idle, so energy is a lower bound.',
	active_assumed_idle:
		'The drive database has no ACTIVE figure for this model, so busy time is priced at idle and energy is a lower bound.',
};
