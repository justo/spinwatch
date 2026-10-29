import { useEffect, useState } from 'react';
import type { PoolMonitoring } from '@spinwatch/shared';
import { api } from '../api';
import { useStore } from '../store';
import { Card } from './ui/Card';
import { Toggle } from './ui/Toggle';

export function poolHelp(p: PoolMonitoring): string {
	if (p.state === 'flash_only') return 'No spinning drives — SSD pools are never monitored';
	if (p.state === 'disabled') return 'Not monitored — no power states, wakes or alerts are recorded';
	const parts = [`${p.drives} drive${p.drives === 1 ? '' : 's'}`];
	if (p.health) parts.push(p.health);
	// Mounting decides attribution, not monitoring: the drive list comes from TrueNAS either way.
	if (p.access === 'not_added') parts.push('wakes cannot be attributed until it is added to the app (see System)');
	return parts.join(' · ');
}

// Saves on each switch rather than with the form above: a pool switched off
// stops being polled on the next tick, so there is no draft worth holding.
export function PoolsCard() {
	const [pools, setPools] = useState<PoolMonitoring[] | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		api
			.getPoolMonitoring()
			.then(setPools)
			.catch(() => setError('Could not load pools'));
	}, []);

	async function toggle(pool: string, monitored: boolean) {
		setBusy(pool);
		setError(null);
		try {
			const updated = await api.setPoolMonitored(pool, monitored);
			setPools(prev => prev?.map(p => (p.pool === pool ? updated : p)) ?? prev);
			// The drive list hides a switched-off pool, and the app loads it once.
			useStore
				.getState()
				.loadDrives()
				.catch(() => {});
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(null);
		}
	}

	return (
		<Card title="Pools">
			{pools === null && !error && <div className="sw-set-help">Loading pools…</div>}
			{pools?.length === 0 && <div className="sw-set-help">No pools reported yet.</div>}
			{pools?.map(p => (
				<div key={p.pool} className="sw-set-row">
					<div>
						<div className="sw-set-label">{p.pool}</div>
						<div className="sw-set-help">{poolHelp(p)}</div>
					</div>
					<div className="sw-set-control">
						<Toggle
							checked={p.state === 'monitored'}
							disabled={p.state === 'flash_only' || busy !== null}
							label={`Monitor ${p.pool}`}
							onChange={v => toggle(p.pool, v)}
						/>
					</div>
				</div>
			))}
			{error && <div className="sw-set-status sw-set-status--alert">{error}</div>}
		</Card>
	);
}
