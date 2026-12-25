import { useCallback, useEffect, useRef, useState } from 'react';
import {
	LOG_LEVEL_NAMES,
	type LogLevelName,
	type LogLevels,
	type LogService,
	type ServiceLogLevel,
} from '@spinwatch/shared';
import { api } from '../api';
import { Card } from './ui/Card';
import { Segmented } from './ui/Segmented';
import { ActionError, RequestError } from './ui/RequestError';
import { APPLIES_NOW, useImmediateChange, writeOrReadBack, type Outcome } from './settings/changes';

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

function outcome({ applied, current }: ServiceLogLevel): Outcome {
	if (applied) return { state: 'applied' };
	return { state: 'waiting', note: current === null ? 'the probe is not answering' : undefined };
}

const change = (service: LogService, choice: Choice) => ({
	id: `log-level:${service}`,
	label: ROWS.find(r => r.service === service)!.label,
	value: choice,
	anchor: 'logging',
});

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

async function readLevels(): Promise<LogLevels> {
	const body = await api.getLogLevels();
	// Settings must not white-screen on a malformed body.
	if (!body?.core || !body?.probe) throw new Error('unexpected response');
	return body;
}

export function LogLevelCard() {
	const [levels, setLevels] = useState<LogLevels | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const { apply, report, busy, error } = useImmediateChange();
	const changed = useRef(new Set<LogService>());
	const revision = useRef(0);

	const load = useCallback(async () => {
		const current = revision.current;
		setLoadFailed(false);
		try {
			const body = await readLevels();
			// Asked before the latest choice, so it would put the old level back.
			if (revision.current !== current) return;
			setLevels(body);
			for (const service of changed.current) {
				report({ ...change(service, body[service].stored ?? DEFAULT), ...outcome(body[service]) }, 'refresh');
			}
		} catch {
			setLoadFailed(true);
		}
	}, [report]);
	useEffect(() => void load(), [load]);

	// The probe picks up a stored level on a later poll, so keep looking until it has.
	const settling = !busy && levels !== null && !(levels.core.applied && levels.probe.applied);
	useEffect(() => {
		if (!settling) return;
		const timer = setInterval(() => void load(), 5000);
		return () => clearInterval(timer);
	}, [settling, load]);

	function choose(service: LogService, choice: Choice) {
		changed.current.delete(service);
		revision.current += 1;
		return apply(change(service, choice), async () => {
			const { current, error } = await writeOrReadBack<LogLevels>(
				() => (choice === DEFAULT ? api.clearLogLevel(service) : api.setLogLevel(service, choice)),
				readLevels,
			);
			setLevels(current && { core: current.core, probe: current.probe });
			if (error !== undefined && current && (current[service].stored ?? DEFAULT) !== choice) throw new Error(error);
			changed.current.add(service);
			if (!current) {
				setLoadFailed(true);
				return { state: 'unconfirmed', note: error };
			}
			return outcome(current[service]);
		});
	}

	return (
		<Card title="Logging" id="logging" meta={APPLIES_NOW}>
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
								value={levels[service].stored ?? DEFAULT}
								busy={busy}
								onChange={choice => void choose(service, choice)}
							/>
						</div>
					</div>
				))}
			{error && <ActionError>Not changed: {error}</ActionError>}
		</Card>
	);
}
