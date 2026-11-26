import type { PowerCaveat } from '@spinwatch/shared';
import { fmtDay } from '../timeline/lib/format';

export type DriveRange = 'day' | 'month' | 'year' | 'all';

export const RANGES: { key: DriveRange; label: string }[] = [
	{ key: 'day', label: 'Day' },
	{ key: 'month', label: 'Month' },
	{ key: 'year', label: 'Year' },
	{ key: 'all', label: 'All time' },
];

export const isRange = (v: string | null): v is DriveRange => RANGES.some(r => r.key === v);

const DAY = 86_400;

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
export function rangeQuery(range: DriveRange, now: number, tz = viewerTimeZone()): Record<string, string> {
	const to = String(now);
	if (range === 'day') return { from: String(now - DAY), to, bin: '60' };
	const from = range === 'all' ? 'all' : String(daysBack(now, range === 'month' ? 30 : 365));
	return { from, to, bin: 'day', tz };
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
	unpriced_state: 'Time in a state the drive database has no power figure for — totals that include it are not shown.',
	busy_unmeasured: 'Part of the awake time has no busy-time record and is priced as idle, so energy is a lower bound.',
	active_assumed_idle:
		'The drive database has no ACTIVE figure for this model, so busy time is priced at idle and energy is a lower bound.',
};
