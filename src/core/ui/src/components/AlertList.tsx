import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useShallow } from 'zustand/shallow';
import { useStore, selectAlerts } from '../store';
import { api, type Alert, type AlertSeverity } from '../api';
import { CloseButton } from './ui/CloseButton';
import { ActionError, RequestError } from './ui/RequestError';

function AlertIcon({ tone }: { tone: AlertSeverity }) {
	const common = {
		width: 14,
		height: 14,
		viewBox: '0 0 24 24',
		fill: 'none',
		stroke: 'currentColor',
		strokeWidth: 2,
		strokeLinecap: 'round' as const,
		strokeLinejoin: 'round' as const,
	};
	if (tone === 'critical') {
		return (
			<svg className="sw-alert__ic" {...common}>
				<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
				<line x1="12" y1="9" x2="12" y2="13" />
				<line x1="12" y1="17" x2="12.01" y2="17" />
			</svg>
		);
	}
	if (tone === 'warn') {
		return (
			<svg className="sw-alert__ic" {...common}>
				<circle cx="12" cy="12" r="10" />
				<line x1="12" y1="8" x2="12" y2="12" />
				<line x1="12" y1="16" x2="12.01" y2="16" />
			</svg>
		);
	}
	return (
		<svg className="sw-alert__ic" {...common}>
			<circle cx="12" cy="12" r="10" />
			<path d="M12 16v-4M12 8h.01" />
		</svg>
	);
}

// Compact relative time, e.g. "14m ago", from a unix-seconds timestamp.
function ago(unixSeconds: number): string {
	const s = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
	if (s < 60) return `${s}s ago`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

function TimerResetLinks({ alert }: { alert: Alert }) {
	if (alert.rule !== 'timer_reset' || alert.disk_id === null) return null;
	return (
		<>
			{' '}
			<Link to={`/inspection#disk-${alert.disk_id}-timer_reset`}>Sleep inspection</Link>
			{alert.context?.remedy === 'truenas-spindown' && (
				<>
					{' · '}
					<Link to="/changes#truenas-spindown">Spin-down patch</Link>
				</>
			)}
		</>
	);
}

export function AlertList() {
	const alerts = useStore(useShallow(selectAlerts));

	const load = useStore(s => s.loadAlerts);
	const loaded = useStore(s => s.alertsLoaded);
	const error = useStore(s => s.alertsError);
	const pending = useStore(s => s.alertsPending);
	const [acknowledging, setAcknowledging] = useState<number | null>(null);
	const [ackError, setAckError] = useState<number | null>(null);

	useEffect(() => {
		void load();
	}, [load]);

	async function acknowledge(id: number) {
		setAcknowledging(id);
		setAckError(null);
		try {
			const result = await api.ackAlert(id);
			if (!result.ok) setAckError(id);
		} catch {
			setAckError(id);
		} finally {
			setAcknowledging(null);
		}
	}

	return (
		<div className="sw-alerts">
			{error && (
				<RequestError retry={load} stale={loaded} pending={pending}>
					Could not load alerts.
				</RequestError>
			)}
			{!error && alerts.length === 0 && (
				<div className="sw-alerts--empty">{loaded ? 'No active alerts' : 'Loading alerts…'}</div>
			)}
			{alerts.map(a => (
				<div key={a.id} className={'sw-alert sw-alert--' + a.severity + (a.acked_at !== null ? ' is-acked' : '')}>
					<AlertIcon tone={a.severity} />
					<div className="sw-alert__body">
						<div className="sw-alert__title">{a.title}</div>
						{a.detail != null && (
							<div className="sw-alert__det">
								{a.detail}
								<TimerResetLinks alert={a} />
							</div>
						)}
						{ackError === a.id && <ActionError>Could not acknowledge alert.</ActionError>}
					</div>
					<div className="sw-alert__side">
						<div className="sw-alert__ts">{ago(a.raised_at)}</div>
						{a.acked_at === null && (
							<CloseButton
								className="sw-alert__ack"
								aria-label="Acknowledge"
								disabled={acknowledging !== null}
								onClick={() => void acknowledge(a.id)}
							/>
						)}
					</div>
				</div>
			))}
		</div>
	);
}
