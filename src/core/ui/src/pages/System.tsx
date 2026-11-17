import { useEffect, useState } from 'react';
import type { PoolMonitoringState } from '@spinwatch/shared';
import { api } from '../api';
import { Card } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { CompatCheckList, useProbeCompat } from '../components/ProbeDiagnostics';
import { PoolAccessList, poolAccessSummary } from '../components/PoolAccessList';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { useDaemonStatus } from '../hooks/useDaemonStatus';

// Relative time from a unix-seconds timestamp, e.g. "14m ago".
function ago(seconds: number | null): string {
	if (seconds === null) return 'never';
	if (seconds < 60) return `${seconds}s ago`;
	const m = Math.floor(seconds / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

function Field({ label, value }: { label: string; value: string }) {
	return (
		<div className="sw-sysfield">
			<span className="sw-sysfield__label">{label}</span>
			<span className="sw-sysfield__value">{value}</span>
		</div>
	);
}

// The System page answers "what is this thing running on, and can it do its
// job?" — the questions you ask before you trust any other page.
//
// The probe's host-compatibility report lives here rather than on Debug because
// it is not debug output: it is the deployment's own state, it names the
// versions monitoring depends on, and it is the first thing to check when the
// numbers elsewhere look wrong. Debug stays a raw inspector.
export default function System() {
	const info = useSystemInfo();
	const daemon = useDaemonStatus();
	const compat = useProbeCompat();
	const [monitoring, setMonitoring] = useState<Record<string, PoolMonitoringState>>({});
	const [config, setConfig] = useState<Record<string, string> | null>(null);

	useEffect(() => {
		api
			.getPoolMonitoring()
			.then(list => setMonitoring(Object.fromEntries(list.map(p => [p.pool, p.state]))))
			.catch(() => {});
		api
			.getConfig()
			.then(setConfig)
			.catch(() => {});
	}, []);

	const pollTone = daemon?.online ? 'ok' : 'alert';
	const pollLabel = daemon?.online ? 'Running' : 'Stopped';

	let compatTone: 'ok' | 'warn' | 'alert' | 'neutral' = 'neutral';
	let compatLabel = 'No report yet';
	if (compat?.ok === false) {
		compatTone = 'alert';
		compatLabel = 'Incompatible';
	} else if (compat?.ok === true) {
		const degraded = compat.checks.some(c => c.status === 'warn');
		compatTone = degraded ? 'warn' : 'ok';
		compatLabel = degraded ? 'Degraded' : 'Compatible';
	}

	const pools = daemon?.pool_access;
	const poolSummary = pools ? poolAccessSummary(pools, monitoring) : null;

	return (
		<div className="sw-sysgrid">
			<Card title="Host">
				{info ? (
					<>
						<Field label="Hostname" value={info.hostname ?? 'unknown'} />
						<Field label="OS" value={info.os_version ?? 'unknown'} />
						<Field label="SpinWatch" value={`${info.app_version} (${info.app_commit})`} />
					</>
				) : (
					<div className="sw-sysempty">Loading…</div>
				)}
			</Card>

			<Card title="Poll loop" meta={<Badge tone={pollTone}>{pollLabel}</Badge>}>
				<Field
					label="Poll interval"
					value={
						config ? `${config.poll_interval_seconds ?? '30'}s · ping ${config.ping_interval_seconds ?? '5'}s` : '—'
					}
				/>
				<Field label="Last ping" value={ago(daemon?.seconds_ago ?? null)} />
				<Field
					label="Watch paths"
					value={
						daemon?.fatrace_paths === undefined
							? 'not reported'
							: daemon.fatrace_paths === null
								? 'disabled'
								: `${daemon.fatrace_paths.length} watched`
					}
				/>
			</Card>

			<Card title="Pool access" meta={poolSummary && <Badge tone={poolSummary.tone}>{poolSummary.label}</Badge>}>
				{pools === undefined && (
					<div className="sw-sysempty">Waiting for the probe to report which pools it was given.</div>
				)}
				{pools?.length === 0 && <div className="sw-sysempty">No pools found on this system.</div>}
				{pools && pools.length > 0 && (
					<>
						<p className="sw-sysnote">
							SpinWatch sees only the pools added to its storage in the TrueNAS app settings. Wakes on the rest are
							still recorded, but cannot say which file or process caused them.
						</p>
						<PoolAccessList pools={pools} monitoring={monitoring} />
					</>
				)}
			</Card>

			<Card
				title="Probe host compatibility"
				meta={<Badge tone={compatTone}>{compatLabel}</Badge>}
				accent={compat?.ok === false}
			>
				{compat === null && <div className="sw-sysempty">Loading…</div>}

				{compat?.ok === null && (
					<div className="sw-sysempty">
						The probe has not reported a compatibility verdict. Either the poll loop has not completed a tick yet, or
						this probe predates host-compatibility checks.
					</div>
				)}

				{compat?.ok === false && (
					<p className="sw-sysnote">
						The probe is up but recording nothing until these are fixed. Restart the probe once the host is corrected.
					</p>
				)}

				{compat && compat.ok !== null && compat.checks.length === 0 && (
					<div className="sw-sysempty">The probe reported a verdict but no check detail.</div>
				)}

				{compat && compat.checks.length > 0 && <CompatCheckList checks={compat.checks} expandPassing />}
			</Card>
		</div>
	);
}
