import { useCallback } from 'react';
import type { FleetPower } from '@spinwatch/shared';
import { api, type Disk, type Stats } from '../../api';
import { StatPill } from '../ui/StatPill';
import { fleetQuery } from '../drives/range';
import type { StatCardId, StatCardSetting } from '../../store/dashboardSlice';
import { STAT_CARDS, livePower, powerSaved, type PowerFigure } from './statCards';
import { useRequest } from '../../hooks/useRequest';
import { RequestError } from '../ui/RequestError';

const REFRESH_MS = 60_000;

function useFleetPower(estimate: boolean, enabled: boolean, revision: number) {
	const read = useCallback(
		(signal: AbortSignal) => {
			const nowSec = Math.floor(Date.now() / 1000);
			return enabled
				? api.getFleetPower({ ...fleetQuery('day', nowSec), ...(estimate ? { estimate: '1' } : {}) }, signal)
				: Promise.resolve(null);
		},
		[estimate, enabled],
	);
	return useRequest(read, { key: enabled, interval: REFRESH_MS, revision });
}

export type StatCardsProps = {
	cards: StatCardSetting[];
	drives: Disk[];
	stats: Stats | null;
	sleeping: number;
	total: number;
	asleep24h: number | null;
	/** Bumped by "poll now" so the power figures refetch with everything else. */
	revision?: number;
};

export function StatCards({ cards, drives, stats, sleeping, total, asleep24h, revision = 0 }: StatCardsProps) {
	const shown = cards.filter(c => c.on);
	const wants = (kind: 'plain' | 'estimate') => shown.some(c => STAT_CARDS[c.id].power === kind);
	const plain = useFleetPower(false, wants('plain'), revision);
	const estimate = useFleetPower(true, wants('estimate'), revision);
	if (shown.length === 0) return null;

	const asleepNote = `${sleeping} / ${total} asleep`;
	const power = (fleet: FleetPower | null, figure: (f: FleetPower, d: Disk[]) => PowerFigure, lead?: string) => {
		if (!fleet) return { value: '—', estimated: false, note: lead };
		const f = figure(fleet, drives);
		return { ...f, note: [lead, f.note].filter(Boolean).join(' · ') || undefined };
	};
	const wakes24h = stats?.wakes_24h ?? 0;
	const dailyAvg = stats ? stats.wakes_7d / 7 : null;

	const render = (id: StatCardId) => {
		const { label } = STAT_CARDS[id];
		switch (id) {
			case 'live-power':
			case 'live-power-est': {
				const f = power(id === 'live-power' ? (plain.data ?? null) : (estimate.data ?? null), livePower, asleepNote);
				return <StatPill key={id} label={label} value={f.value} unit={f.unit} note={f.note} estimated={f.estimated} />;
			}
			case 'saved-24h':
			case 'saved-24h-est': {
				const f = power(id === 'saved-24h' ? (plain.data ?? null) : (estimate.data ?? null), powerSaved);
				return <StatPill key={id} label={label} value={f.value} unit={f.unit} note={f.note} estimated={f.estimated} />;
			}
			case 'asleep-24h':
				return (
					<StatPill
						key={id}
						label={label}
						value={asleep24h == null ? '—' : String(asleep24h)}
						unit={asleep24h == null ? undefined : '% spun down'}
					/>
				);
			case 'wakes-24h':
				return (
					<StatPill
						key={id}
						label={label}
						value={stats ? String(wakes24h) : '—'}
						unit="pool wakes"
						tone={wakes24h > 0 ? 'warn' : undefined}
						note={
							dailyAvg === null
								? undefined
								: `avg ${dailyAvg < 10 ? dailyAvg.toFixed(1) : Math.round(dailyAvg)} / day · 7d`
						}
					/>
				);
			case 'asleep-now':
				return <StatPill key={id} label={label} value={`${sleeping} / ${total}`} unit="drives" />;
			case 'wakes-7d':
				return <StatPill key={id} label={label} value={stats ? String(stats.wakes_7d) : '—'} unit="pool wakes" />;
		}
	};

	return (
		<>
			{plain.error && (
				<RequestError retry={plain.retry} pending={plain.pending} stale={!!plain.data}>
					Could not load fleet power figures.
				</RequestError>
			)}
			{estimate.error && (
				<RequestError retry={estimate.retry} pending={estimate.pending} stale={!!estimate.data}>
					Could not load estimated fleet power figures.
				</RequestError>
			)}
			<div className="sw-stat-row sw-stat-row--fluid" data-testid="dashboard-stats">
				{shown.map(c => render(c.id))}
			</div>
		</>
	);
}
