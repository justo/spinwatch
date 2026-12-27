import type { PoolMonitoring } from '@spinwatch/shared';
import { Card } from './ui/Card';
import { Toggle } from './ui/Toggle';
import { RequestError } from './ui/RequestError';
import { SAVE_TO_APPLY } from './settings/changes';
import type { SettingsConfig } from './settings/useSettingsConfig';

export function poolHelp(p: PoolMonitoring): string {
	if (p.state === 'flash_only') return 'No spinning drives. SSD pools are never monitored';
	if (p.state === 'disabled') return 'Not monitored: no power states, wakes or alerts are recorded';
	const parts = [`${p.drives} drive${p.drives === 1 ? '' : 's'}`];
	if (p.health) parts.push(p.health);
	return parts.join(' · ');
}

export function PoolsCard({ config }: { config: SettingsConfig }) {
	const { data: pools, error: loadFailed, retry: load } = config.pools;
	return (
		<Card title="Pools" id="pools" meta={SAVE_TO_APPLY}>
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
							checked={p.state !== 'flash_only' && config.value(`pool:${p.pool}`) === 'true'}
							disabled={p.state === 'flash_only'}
							busy={config.saving}
							label={`Monitor ${p.pool}`}
							onChange={v => config.edit(`pool:${p.pool}`, String(v))}
						/>
					</div>
				</div>
			))}
		</Card>
	);
}
