import { useEffect, useState } from 'react';
import type { EnhancedTracingSetting } from '@spinwatch/shared';
import { api } from '../api';
import { Card } from './ui/Card';
import { ActionError } from './ui/RequestError';
import { Toggle } from './ui/Toggle';

export function EnhancedTracingCard() {
	const [setting, setSetting] = useState<EnhancedTracingSetting | null>(null);
	const [busy, setBusy] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const loaded = setting !== null;

	useEffect(() => {
		if (busy) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		const refresh = async () => {
			try {
				const next = await api.getEnhancedTracing();
				if (cancelled) return;
				setSetting(next);
				setLoadFailed(false);
			} catch {
				if (!cancelled) setLoadFailed(true);
			}
			if (!cancelled) timer = setTimeout(refresh, 5000);
		};
		timer = setTimeout(refresh, loaded ? 5000 : 0);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [busy, loaded]);

	async function choose(enabled: boolean) {
		setBusy(true);
		setError(null);
		try {
			setSetting(enabled ? await api.setEnhancedTracing(true) : await api.clearEnhancedTracing());
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	}

	const effective = setting?.effective;
	const since = effective?.since_ms;
	return (
		<Card title="Enhanced tracing">
			<div className="sw-set-row">
				<div>
					<div className="sw-set-label">Exact ZFS transaction group writers</div>
					<div className="sw-set-help">
						Enable during an investigation to identify processes that contributed to a flush. This adds tracing
						overhead.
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
							</>
						) : loadFailed ? (
							'Could not load enhanced tracing'
						) : (
							'Loading enhanced tracing…'
						)}
					</div>
				</div>
				<Toggle
					label="Enhanced tracing"
					checked={setting?.requested ?? false}
					onChange={choose}
					disabled={!setting || busy}
				/>
			</div>
			{error && <ActionError>{error}</ActionError>}
		</Card>
	);
}
