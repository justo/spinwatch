import { useEffect, useState } from 'react';
import {
	LOG_LEVEL_NAMES,
	targetLogLevel,
	type LogLevelName,
	type LogLevels,
	type LogService,
	type ServiceLogLevel,
} from '@spinwatch/shared';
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

const DEFAULT = 'default';
type Choice = LogLevelName | typeof DEFAULT;

const REFRESH_WHILE_WAITING_MS = 5_000;

// Running somewhere other than where Settings says. Only a probe can lag.
export function isWaiting(level: ServiceLogLevel): boolean {
	const target = targetLogLevel(level);
	return level.report === 'ok' && target !== null && level.current !== target;
}

export function levelHelp(level: ServiceLogLevel): string {
	const { stored, current, boot } = level;
	const env = boot ? `the container's LOG_LEVEL (${boot})` : "the container's LOG_LEVEL";
	if (level.report === 'unreachable') {
		return stored
			? `Saved as ${stored}; the probe is not answering, and gets it when it is back.`
			: 'The probe is not answering, so its level is unknown.';
	}
	if (level.report === 'unreported') {
		return stored
			? `Saved as ${stored} and sent; this probe is too old to report its level back.`
			: 'This probe is too old to report its level; update it to set one from here.';
	}
	if (isWaiting(level)) {
		return stored
			? `Saved as ${stored}; waiting for the probe to take it (running at ${current}).`
			: `Back to ${env}; waiting for the probe to take it (running at ${current}).`;
	}
	return stored ? `Running at ${current}. Overrides ${env}.` : `Running at ${current}, from ${env}.`;
}

// Saves on each click, like the Pools card: a level only matters while it is
// running, so there is no draft worth holding.
export function LogLevelCard() {
	const [levels, setLevels] = useState<LogLevels | null>(null);
	const [busy, setBusy] = useState<LogService | null>(null);
	const [error, setError] = useState<string | null>(null);

	// An older server answers this route with something else entirely, and
	// Settings must not white-screen on it.
	const load = () =>
		api.getLogLevels().then(body => {
			if (!body?.core || !body?.probe) throw new Error('unexpected response');
			setLevels(body);
		});

	useEffect(() => {
		load().catch(() => setError('Could not load log levels'));
	}, []);

	// The poll loop delivers what the PUT could not; re-read until it has.
	const waiting = levels !== null && ROWS.some(({ service }) => isWaiting(levels[service]));
	useEffect(() => {
		if (!waiting) return;
		const id = setInterval(() => load().catch(() => {}), REFRESH_WHILE_WAITING_MS);
		return () => clearInterval(id);
	}, [waiting]);

	async function choose(service: LogService, choice: Choice) {
		setBusy(service);
		setError(null);
		try {
			const result = choice === DEFAULT ? await api.clearLogLevel(service) : await api.setLogLevel(service, choice);
			setLevels({ core: result.core, probe: result.probe });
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
					const selected: Choice = levels[service].stored ?? DEFAULT;
					return (
						<div key={service} className="sw-set-row">
							<div>
								<div className="sw-set-label">{label}</div>
								<div className="sw-set-help">
									{help} {levelHelp(levels[service])}
								</div>
							</div>
							<div className="sw-set-control" role="group" aria-label={label}>
								{([DEFAULT, ...LOG_LEVEL_NAMES] as Choice[]).map(choice => (
									<Button
										key={choice}
										variant={selected === choice ? 'primary' : 'secondary'}
										aria-pressed={selected === choice}
										title={choice === DEFAULT ? "Use the container's LOG_LEVEL" : undefined}
										disabled={busy !== null}
										onClick={() => choose(service, choice)}
									>
										{choice}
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
