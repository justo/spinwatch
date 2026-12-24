import { useEffect, useRef, useState } from 'react';
import type { EnhancedTracingSetting } from '@spinwatch/shared';
import { api } from '../api';
import { Card } from './ui/Card';
import { ActionError } from './ui/RequestError';
import { Toggle } from './ui/Toggle';
import { APPLIES_NOW, useImmediateChange, type Outcome } from './settings/changes';

// Core stores the request and the probe acts on it, so a saved request is not yet tracing.
function outcome({ requested, effective }: EnhancedTracingSetting): Outcome {
	if (!effective) return { state: 'waiting', note: 'the probe is not answering' };
	if (requested === (effective.state === 'on')) return { state: 'applied' };
	if (!requested || effective.state === 'off') return { state: 'waiting' };
	const unsupported = effective.state === 'unsupported' ? 'this probe does not support it' : undefined;
	return { state: 'failed', note: effective.reason ?? unsupported };
}

const change = (enabled: boolean) => ({
	id: 'enhanced-tracing',
	label: 'Enhanced tracing',
	value: enabled ? 'on' : 'off',
	anchor: 'enhanced-tracing',
});

export function EnhancedTracingCard() {
	const [setting, setSetting] = useState<EnhancedTracingSetting | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const { apply, report, busy, error } = useImmediateChange();
	const changed = useRef(false);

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
				if (changed.current) report({ ...change(next.requested), ...outcome(next) }, 'refresh');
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
	}, [busy, loaded, report]);

	function choose(enabled: boolean) {
		// A failed request keeps its entry; the next poll would otherwise report the old value as applied.
		changed.current = false;
		return apply(change(enabled), async () => {
			const next = enabled ? await api.setEnhancedTracing(true) : await api.clearEnhancedTracing();
			setSetting(next);
			changed.current = true;
			return outcome(next);
		});
	}

	const effective = setting?.effective;
	const since = effective?.since_ms;
	return (
		<Card title="Enhanced tracing" id="enhanced-tracing" meta={APPLIES_NOW}>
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
						checked={setting?.requested ?? false}
						onChange={v => void choose(v)}
						disabled={!setting}
						busy={busy}
					/>
				</div>
			</div>
			{error && <ActionError>Not changed: {error}</ActionError>}
		</Card>
	);
}
