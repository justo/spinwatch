import { SAVE_TO_APPLY } from './settings/changes';
import type { SettingsConfig } from './settings/useSettingsConfig';
import { LOG_LEVEL_NAMES, type LogLevelName, type LogService, type ServiceLogLevel } from '@spinwatch/shared';
import { Card } from './ui/Card';
import { Segmented } from './ui/Segmented';
import { RequestError } from './ui/RequestError';

const ROWS: Array<{ service: LogService; label: string; help: string }> = [
	{ service: 'core', label: 'Core log level', help: 'Web service.' },
	{
		service: 'probe',
		label: 'Probe log level',
		help: 'Drive reader.',
	},
];

const DEFAULT = 'default';
type Choice = LogLevelName | typeof DEFAULT;

const OPTIONS = ([DEFAULT, ...LOG_LEVEL_NAMES] as Choice[]).map(key => ({
	key,
	label: key,
	title: key === DEFAULT ? "Use the container's LOG_LEVEL" : undefined,
}));

export function levelHelp({ stored, current, boot, applied }: ServiceLogLevel): string {
	if (current === null)
		return stored ? `Saved as ${stored}; the probe is not answering.` : 'The probe is not answering.';
	const env = `the container's LOG_LEVEL (${boot})`;
	if (!applied) {
		return stored
			? `Saved as ${stored}; not applied yet (running at ${current}).`
			: `Back to ${env}; not applied yet (running at ${current}).`;
	}
	return stored ? `Running at ${current}. Overrides ${env}.` : `Running at ${current}, from ${env}.`;
}

export function LogLevelCard({ config }: { config: SettingsConfig }) {
	const { data: levels, error: loadFailed, retry: load } = config.levels;
	return (
		<Card title="Logging" id="logging" meta={SAVE_TO_APPLY}>
			{levels === null &&
				(loadFailed ? (
					<RequestError retry={() => void load()}>Could not load log levels</RequestError>
				) : (
					<div className="sw-set-help">Loading log levels…</div>
				))}
			{levels &&
				ROWS.map(({ service, label, help }) => (
					<div key={service} className="sw-set-row">
						<div>
							<div className="sw-set-label">{label}</div>
							<div className="sw-set-help">
								{help} {levelHelp(levels[service])}
							</div>
						</div>
						<div className="sw-set-control">
							<Segmented
								label={label}
								options={OPTIONS}
								value={config.value(`log-level:${service}`)}
								busy={config.saving}
								onChange={choice => config.edit(`log-level:${service}`, choice)}
							/>
						</div>
					</div>
				))}
		</Card>
	);
}
