import { useEffect, useState } from 'react';
import type { PoolMonitoring } from '@spinwatch/shared';
import { api } from '../api';
import { useStore } from '../store';
import { Card } from './ui/Card';
import { Toggle } from './ui/Toggle';
import { ActionError, RequestError } from './ui/RequestError';
import { APPLIES_NOW, useImmediateChange, writeOrReadBack } from './settings/changes';

export function poolHelp(p: PoolMonitoring): string {
	if (p.state === 'flash_only') return 'No spinning drives. SSD pools are never monitored';
	if (p.state === 'disabled') return 'Not monitored: no power states, wakes or alerts are recorded';
	const parts = [`${p.drives} drive${p.drives === 1 ? '' : 's'}`];
	if (p.health) parts.push(p.health);
	return parts.join(' · ');
}

export function PoolsCard() {
	const [pools, setPools] = useState<PoolMonitoring[] | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const { apply, busy, error } = useImmediateChange();

	function load() {
		setLoadFailed(false);
		api
			.getPoolMonitoring()
			.then(setPools)
			.catch(() => setLoadFailed(true));
	}
	useEffect(load, []);

	const toggle = (pool: string, monitored: boolean) =>
		apply(
			{
				id: `pool:${pool}`,
				label: `Pool ${pool}`,
				value: monitored ? 'monitored' : 'not monitored',
				anchor: 'pools',
			},
			async () => {
				const { current, error } = await writeOrReadBack(
					() => api.setPoolMonitored(pool, monitored),
					() => api.getPoolMonitoring(),
				);
				setPools(current);
				if (!current) {
					setLoadFailed(true);
					return { state: 'unconfirmed', note: error };
				}
				const stored = current.find(p => p.pool === pool)?.state === 'monitored';
				if (error !== undefined && stored !== monitored) throw new Error(error);
				// The drive list hides a switched-off pool, and the app loads it once.
				void useStore.getState().loadDrives();
			},
		);

	return (
		<Card title="Pools" id="pools" meta={APPLIES_NOW}>
			{loadFailed && <RequestError retry={load}>Could not load pools</RequestError>}
			{pools === null && !loadFailed && <div className="sw-set-help">Loading pools…</div>}
			{pools?.length === 0 && <div className="sw-set-help">No pools reported yet.</div>}
			{pools?.map(p => (
				<div key={p.pool} className="sw-set-row sw-set-row--switch">
					<div>
						<div className="sw-set-label">{p.pool}</div>
						<div className="sw-set-help">{poolHelp(p)}</div>
					</div>
					<div className="sw-set-control">
						<Toggle
							checked={p.state === 'monitored'}
							disabled={p.state === 'flash_only'}
							busy={busy}
							label={`Monitor ${p.pool}`}
							onChange={v => void toggle(p.pool, v)}
						/>
					</div>
				</div>
			))}
			{error && <ActionError>Not changed: {error}</ActionError>}
		</Card>
	);
}
