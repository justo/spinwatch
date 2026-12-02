import type { FleetPower } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { systemTotals } from '../drives/SystemPower';
import { fmtEnergy, fmtPct, fmtWatts } from '../drives/range';
import type { StatCardId } from '../../store/dashboardSlice';

export type StatCardMeta = { label: string; name: string; description: string; power?: 'plain' | 'estimate' };

export const STAT_CARDS: Record<StatCardId, StatCardMeta> = {
	'live-power': {
		label: 'LIVE POWER',
		name: 'Live power',
		description: 'Current wattage of every drive with model wattage data',
		power: 'plain',
	},
	'live-power-est': {
		label: 'LIVE POWER (EST.)',
		name: 'Live power (estimate)',
		description: 'Every drive, with typical-drive wattage where model data is missing',
		power: 'estimate',
	},
	'saved-24h': {
		label: 'POWER SAVED · 24H',
		name: 'Power saved · 24h',
		description: 'Energy standby saved, drives with model wattage data',
		power: 'plain',
	},
	'saved-24h-est': {
		label: 'POWER SAVED · 24H (EST.)',
		name: 'Power saved · 24h (estimate)',
		description: 'Every drive, with typical-drive wattage where model data is missing',
		power: 'estimate',
	},
	'asleep-24h': { label: 'ASLEEP · 24H', name: 'Asleep · 24h', description: 'Share of drive time spun down' },
	'wakes-24h': {
		label: 'WAKE EVENTS · 24H',
		name: 'Wake events · 24h',
		description: 'Pool wakes, against the 7-day average',
	},
	'asleep-now': { label: 'ASLEEP NOW', name: 'Asleep now', description: 'Drives in standby right now' },
	'wakes-7d': { label: 'WAKE EVENTS · 7D', name: 'Wake events · 7d', description: 'Pool wakes over the last week' },
};

export type PowerFigure = { value: string; unit?: string; note?: string; estimated: boolean };

// Drives the probe reports but the fleet figures cannot price are counted out loud,
// so a plain card covering three of eight drives does not read as the whole NAS.
const coverage = (priced: number, total: number) => (priced < total ? `${priced} of ${total} drives` : null);

export function livePower(fleet: FleetPower, disks: Disk[]): PowerFigure {
	// The same drives the asleep count covers: a drive whose power state is never read has no live wattage.
	const present = new Set(disks.filter(d => d.present !== false && d.current_tier !== 'unsupported').map(d => d.id));
	const priced = fleet.drives.filter(d => present.has(d.disk_id) && d.now.watts !== null);
	if (priced.length === 0) {
		const waitingForReading = fleet.drives.some(
			d => present.has(d.disk_id) && d.now.reading === null && !d.totals.caveats.includes('no_profile'),
		);
		return { value: '—', note: waitingForReading ? 'no live reading' : 'no wattage data', estimated: false };
	}
	const watts = priced.reduce((sum, d) => sum + (d.now.watts ?? 0), 0);
	const lowerBound = priced.some(d => d.now.lower_bound);
	const [num, unit] = fmtWatts(watts).split(' ');
	return {
		value: (lowerBound ? '≥ ' : '') + num,
		unit,
		note: coverage(priced.length, present.size) ?? undefined,
		estimated: priced.some(d => d.now.typical),
	};
}

export function powerSaved(fleet: FleetPower, disks: Disk[]): PowerFigure {
	const t = systemTotals(disks, fleet);
	if (t.drives === 0) return { value: '—', note: 'no wattage data', estimated: false };
	const ratio = t.noStandby > 0 ? t.saved / t.noStandby : null;
	const pct = ratio === null ? null : t.lowerBound && ratio > 0 ? `≤ ${Math.ceil(ratio * 100)}%` : fmtPct(ratio);
	const [num, unit] = fmtEnergy(t.saved).split(' ');
	const notes = [pct && `${pct} below no-standby`, coverage(t.drives, t.drives + t.unpriced)].filter(Boolean);
	return {
		value: num,
		unit,
		note: notes.join(' · ') || undefined,
		estimated: t.savingsTypical || t.benchmarkTypical,
	};
}
