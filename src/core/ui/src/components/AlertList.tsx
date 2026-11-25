import { useEffect } from 'react';
import { useShallow } from 'zustand/shallow';
import { useStore, selectAlerts } from '../store';
import { api, type AlertSeverity } from '../api';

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

export function AlertList() {
	const alerts = useStore(useShallow(selectAlerts));

	useEffect(() => {
		useStore
			.getState()
			.loadAlerts()
			.catch(() => {});
	}, []);

	if (alerts.length === 0) {
		return <div className="sw-alerts sw-alerts--empty">No active alerts</div>;
	}

	return (
		<div className="sw-alerts">
			{alerts.map(a => (
				<div key={a.id} className={'sw-alert sw-alert--' + a.severity + (a.acked_at !== null ? ' is-acked' : '')}>
					<AlertIcon tone={a.severity} />
					<div className="sw-alert__body">
						<div className="sw-alert__title">{a.title}</div>
						{a.detail != null && <div className="sw-alert__det">{a.detail}</div>}
					</div>
					<div className="sw-alert__side">
						<div className="sw-alert__ts">{ago(a.raised_at)}</div>
						{a.acked_at === null && (
							<button
								className="sw-alert__ack"
								title="Acknowledge"
								aria-label="Acknowledge alert"
								onClick={() => {
									api.ackAlert(a.id).catch(() => {});
								}}
							>
								<svg
									width="12"
									height="12"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth={2}
									strokeLinecap="round"
									aria-hidden="true"
								>
									<path d="M18 6 6 18M6 6l12 12" />
								</svg>
							</button>
						)}
					</div>
				</div>
			))}
		</div>
	);
}
