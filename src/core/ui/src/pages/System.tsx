import { api } from '../api';
import { Card } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { CompatCheckList, useProbeCompat } from '../components/ProbeDiagnostics';
import { PoolAccessList, poolAccessSummary } from '../components/PoolAccessList';
import { CaptureCoverageList, captureSummary } from '../components/CaptureCoverageList';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';
import { RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';
import type { ProbeSensorFailure } from '@spinwatch/shared';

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

function SensorReport({ failures }: { failures: ProbeSensorFailure[] | undefined }) {
	const { hour12 } = useTimeFormat();
	if (!failures?.length) {
		return (
			<div className="sw-sysempty">{failures ? 'No sensor failures reported.' : 'Sensor status unavailable.'}</div>
		);
	}
	return (
		<div className="sw-compat__group sw-probe-sensors">
			{failures.map(sensor => (
				<div key={sensor.name} className={`sw-compat__row sw-compat__row--${sensor.running ? 'ok' : 'warn'}`}>
					<div className="sw-compat__vals">
						<span className="sw-compat__name">{sensor.name}</span>
						<Badge tone={sensor.running ? 'ok' : 'warn'}>{sensor.running ? 'Recovered' : 'Stopped'}</Badge>
					</div>
					<div className="sw-compat__vals">
						{sensor.failures} {sensor.failures === 1 ? 'failure' : 'failures'} · Last failure{' '}
						{fmtDatetime(sensor.last_error_at, hour12)}
					</div>
					{sensor.last_error && <div className="sw-compat__detail">{sensor.last_error}</div>}
				</div>
			))}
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
	const host = useSystemInfo();
	const poll = useDaemonStatus();
	const report = useProbeCompat();
	const poolsRequest = useRequest(api.getPoolMonitoring);
	const configRequest = useRequest(api.getConfig);
	const captureRequest = useRequest(api.getCaptureCoverage);
	const info = host.data;
	const daemon = poll.data;
	const compat = report.data;
	const config = configRequest.data;
	const monitoring = Object.fromEntries((poolsRequest.data ?? []).map(p => [p.pool, p.state]));

	const pollTone = daemon?.online ? 'ok' : 'alert';
	const pollLabel = daemon ? (daemon.online ? 'Running' : 'Stopped') : 'Unknown';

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

	const capture = captureRequest.data;
	const captureBadge = capture ? captureSummary(capture.status) : null;

	const pools = daemon?.pool_access;
	const poolSummary = pools ? poolAccessSummary(pools, monitoring) : null;

	return (
		<div className="sw-sysgrid">
			<Card title="Host">
				{host.error && (
					<RequestError retry={host.retry} pending={host.pending} stale={!!info}>
						Could not load host information.
					</RequestError>
				)}
				{info ? (
					<>
						<Field label="Hostname" value={info.hostname ?? 'unknown'} />
						<Field label="OS" value={info.os_version ?? 'unknown'} />
						<Field label="SpinWatch" value={`${info.app_version} (${info.app_commit})`} />
					</>
				) : (
					!host.error && <div className="sw-sysempty">Loading…</div>
				)}
			</Card>

			<Card title="Poll loop" meta={<Badge tone={pollTone}>{pollLabel}</Badge>}>
				{poll.error && (
					<RequestError retry={poll.retry} pending={poll.pending} stale={!!daemon}>
						Could not load the poll loop status.
					</RequestError>
				)}
				{configRequest.error && (
					<RequestError retry={configRequest.retry} pending={configRequest.pending} stale={!!config}>
						Could not load polling settings.
					</RequestError>
				)}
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

			<Card title="Probe sensors">
				<SensorReport failures={daemon?.sensor_failures} />
			</Card>

			<Card title="Capture" meta={captureBadge && <Badge tone={captureBadge.tone}>{captureBadge.label}</Badge>}>
				{captureRequest.error && (
					<RequestError retry={captureRequest.retry} pending={captureRequest.pending} stale={!!capture}>
						Could not load capture coverage.
					</RequestError>
				)}
				{capture ? (
					<CaptureCoverageList coverage={capture} />
				) : (
					!captureRequest.error && <div className="sw-sysempty">Loading…</div>
				)}
			</Card>

			<Card title="Pool access" meta={poolSummary && <Badge tone={poolSummary.tone}>{poolSummary.label}</Badge>}>
				{poolsRequest.error && (
					<RequestError retry={poolsRequest.retry} pending={poolsRequest.pending} stale={!!poolsRequest.data}>
						Could not load pool monitoring settings.
					</RequestError>
				)}
				{pools === undefined && !poll.error && (
					<div className="sw-sysempty">Waiting for the probe to report which pools it was given.</div>
				)}
				{pools?.length === 0 && <div className="sw-sysempty">No pools found on this system.</div>}
				{pools && pools.length > 0 && (
					<>
						<p className="sw-sysnote">
							Wakes on pools outside the app’s storage are recorded without file attribution.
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
				{report.error && (
					<RequestError retry={report.retry} pending={report.pending} stale={!!compat}>
						Could not load probe compatibility.
					</RequestError>
				)}
				{compat === undefined && !report.error && <div className="sw-sysempty">Loading…</div>}

				{compat?.ok === null && <div className="sw-sysempty">Not reported yet.</div>}

				{compat?.ok === false && <p className="sw-sysnote">Recording is stopped. Fix these, then restart the probe.</p>}

				{compat && compat.ok !== null && compat.checks.length === 0 && (
					<div className="sw-sysempty">The probe reported a verdict but no check detail.</div>
				)}

				{compat && compat.checks.length > 0 && <CompatCheckList checks={compat.checks} expandPassing />}
			</Card>
		</div>
	);
}
