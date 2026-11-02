import { useEffect, useState } from 'react';
import { LOG_LEVEL_NAMES, type LogLevelName, type LogLevels, type LogService } from '@spinwatch/shared';
import { api } from '../api';
import { Card } from './ui/Card';
import { Button } from './ui/Button';

const ROWS: Array<{ service: LogService; label: string; help: string }> = [
	{ service: 'core', label: 'Core log level', help: 'The web service: poll loop, alerts, API.' },
	{
		service: 'probe',
		label: 'Probe log level',
		help: 'The privileged container: drive reads, sensors, TrueNAS calls.',
	},
];

export function levelHelp(service: LogService, levels: LogLevels, undelivered: boolean): string {
	const { stored, current } = levels[service];
	if (service === 'probe' && current === null) {
		return stored
			? `Saved as ${stored}; the probe is not answering, and gets it when it is back.`
			: 'The probe is not answering, so its level is unknown.';
	}
	if (undelivered || (stored && current !== stored)) return `Saved as ${stored}; waiting for the probe to take it.`;
	if (!stored) return `Running at ${current}, from the container's LOG_LEVEL.`;
	return `Running at ${current}. Overrides the container's LOG_LEVEL.`;
}

// Saves on each click, like the Pools card: a level only matters while it is
// running, so there is no draft worth holding.
export function LogLevelCard() {
	const [levels, setLevels] = useState<LogLevels | null>(null);
	const [busy, setBusy] = useState<LogService | null>(null);
	const [undelivered, setUndelivered] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// An older server answers this route with something else entirely, and
	// Settings must not white-screen on it.
	useEffect(() => {
		api
			.getLogLevels()
			.then(body => {
				if (!body?.core || !body?.probe) throw new Error('unexpected response');
				setLevels(body);
			})
			.catch(() => setError('Could not load log levels'));
	}, []);

	async function choose(service: LogService, level: LogLevelName) {
		setBusy(service);
		setError(null);
		try {
			const result = await api.setLogLevel(service, level);
			setLevels({ core: result.core, probe: result.probe });
			if (service === 'probe') setUndelivered(!result.delivered);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(null);
		}
	}

	return (
		<Card title="Logging">
			{levels === null && !error && <div className="sw-set-help">Loading log levels…</div>}
			{levels &&
				ROWS.map(({ service, label, help }) => {
					const selected = levels[service].stored ?? levels[service].current;
					return (
						<div key={service} className="sw-set-row">
							<div>
								<div className="sw-set-label">{label}</div>
								<div className="sw-set-help">
									{help} {levelHelp(service, levels, service === 'probe' && undelivered)}
								</div>
							</div>
							<div className="sw-set-control" role="group" aria-label={label}>
								{LOG_LEVEL_NAMES.map(level => (
									<Button
										key={level}
										variant={selected === level ? 'primary' : 'secondary'}
										aria-pressed={selected === level}
										disabled={busy !== null}
										onClick={() => choose(service, level)}
									>
										{level}
									</Button>
								))}
							</div>
						</div>
					);
				})}
			<div className="sw-set-help">
				Debug shows every attempt behind a failure that otherwise warns once. Both services write to the Logs page.
			</div>
			{error && <div className="sw-set-status sw-set-status--alert">{error}</div>}
		</Card>
	);
}
