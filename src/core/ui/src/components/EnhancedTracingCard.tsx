import { SAVE_TO_APPLY } from './settings/changes';
import type { SettingsConfig } from './settings/useSettingsConfig';
import { Card } from './ui/Card';
import { Toggle } from './ui/Toggle';

export function EnhancedTracingCard({ config }: { config: SettingsConfig }) {
	const { data: setting, error: loadFailed } = config.tracing;
	const effective = setting?.effective;
	const since = effective?.since_ms;
	return (
		<Card title="Enhanced tracing" id="enhanced-tracing" meta={SAVE_TO_APPLY}>
			<div className="sw-set-row sw-set-row--switch">
				<div>
					<div className="sw-set-label">Trace ZFS writes</div>
					<div className="sw-set-help">
						Match writers to the exact ZFS flush that woke the disk. Tracing adds overhead on all ZFS pools, including
						excluded SSD pools.
					</div>
					<div className="sw-set-help" role="status">
						{setting ? (
							<>
								Requested {setting.requested ? 'on' : 'off'} · Effective {effective?.state ?? 'unknown'}
								{since != null && (
									<>
										{' '}
										since <time dateTime={new Date(since).toISOString()}>{new Date(since).toLocaleString()}</time>
									</>
								)}
								{effective?.reason && <div>{effective.reason}</div>}
								{loadFailed && <div>Could not refresh. This may be out of date.</div>}
							</>
						) : loadFailed ? (
							'Could not load enhanced tracing'
						) : (
							'Loading enhanced tracing…'
						)}
					</div>
				</div>
				<div className="sw-set-control">
					<Toggle
						label="Enhanced tracing"
						checked={config.value('enhanced-tracing') === 'true'}
						onChange={v => config.edit('enhanced-tracing', String(v))}
						disabled={!setting}
						busy={config.saving}
					/>
				</div>
			</div>
		</Card>
	);
}
