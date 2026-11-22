import { useEffect, useState } from 'react';
import { api } from '../api';
import { useTimeFormat } from '../hooks/useTimeFormat';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Toggle } from '../components/ui/Toggle';
import { ApiKeysCard } from '../components/ApiKeysCard';
import { AccountCard } from '../components/AccountCard';
import { PlatformCard } from '../components/PlatformCard';
import { DatabaseCard } from '../components/DatabaseCard';
import { PoolsCard } from '../components/PoolsCard';
import { LogLevelCard } from '../components/LogLevelCard';
import { StoredWriteKey } from '../components/remedies/StoredWriteKey';
import { SYSTEM_CHANGES_KEY, systemChangesEnabled } from '@spinwatch/shared';
import { setSystemChangesEnabled } from '../hooks/useSystemChangesEnabled';

type Draft = {
	poll_interval_seconds: number;
	ping_interval_seconds: number;
	epc_recheck_hours: number;
	fatrace_enabled: boolean;
	retention_days: number;
	attribution_window_seconds: number;
	continuous_attribution_enabled: boolean;
	continuous_sample_interval_seconds: number;
	session_gap_seconds: number;
	continuous_retention_days: number;
	platter_io_retention_days: number;
	system_changes_enabled: boolean;
};

function parseDraft(cfg: Record<string, string>): Draft {
	return {
		poll_interval_seconds: parseInt(cfg.poll_interval_seconds ?? '30'),
		ping_interval_seconds: parseInt(cfg.ping_interval_seconds ?? '5'),
		epc_recheck_hours: parseInt(cfg.epc_recheck_hours ?? '6'),
		fatrace_enabled: cfg.fatrace_enabled !== 'false',
		retention_days: parseInt(cfg.retention_days ?? '0'),
		attribution_window_seconds: parseInt(cfg.attribution_window_seconds ?? '5'),
		continuous_attribution_enabled: cfg.continuous_attribution_enabled === 'true',
		continuous_sample_interval_seconds: parseInt(cfg.continuous_sample_interval_seconds ?? '10'),
		session_gap_seconds: parseInt(cfg.session_gap_seconds ?? '120'),
		continuous_retention_days: parseInt(cfg.continuous_retention_days ?? '7'),
		platter_io_retention_days: parseInt(cfg.platter_io_retention_days ?? '30'),
		system_changes_enabled: systemChangesEnabled(cfg),
	};
}

export default function Settings() {
	const [saved, setSaved] = useState<Draft | null>(null);
	const [draft, setDraft] = useState<Draft | null>(null);
	const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
	const [connectionRevision, setConnectionRevision] = useState(0);

	const [loadError, setLoadError] = useState<string | null>(null);
	const [loadAttempt, setLoadAttempt] = useState(0);

	useEffect(() => {
		setLoadError(null);
		api.getConfig().then(
			cfg => {
				const d = parseDraft(cfg);
				setSaved(d);
				setDraft(d);
			},
			e => setLoadError(e instanceof Error ? e.message : String(e)),
		);
	}, [loadAttempt]);

	function set<K extends keyof Draft>(key: K, val: Draft[K]) {
		setDraft(prev => (prev ? { ...prev, [key]: val } : prev));
		setStatus('idle');
	}

	async function save() {
		if (!draft) return;
		setStatus('saving');
		try {
			await api.patchConfig({
				poll_interval_seconds: String(draft.poll_interval_seconds),
				ping_interval_seconds: String(draft.ping_interval_seconds),
				epc_recheck_hours: String(draft.epc_recheck_hours),
				fatrace_enabled: String(draft.fatrace_enabled),
				retention_days: String(draft.retention_days),
				attribution_window_seconds: String(draft.attribution_window_seconds),
				continuous_attribution_enabled: String(draft.continuous_attribution_enabled),
				continuous_sample_interval_seconds: String(draft.continuous_sample_interval_seconds),
				session_gap_seconds: String(draft.session_gap_seconds),
				continuous_retention_days: String(draft.continuous_retention_days),
				platter_io_retention_days: String(draft.platter_io_retention_days),
				[SYSTEM_CHANGES_KEY]: String(draft.system_changes_enabled),
			});
			setSaved(draft);
			setSystemChangesEnabled(draft.system_changes_enabled);
			setStatus('saved');
			setTimeout(() => setStatus('idle'), 2500);
		} catch {
			setStatus('error');
		}
	}

	function cancel() {
		if (saved) setDraft({ ...saved });
		setStatus('idle');
	}

	const { hour12, setHour12 } = useTimeFormat();
	const dirty = draft && saved && JSON.stringify(draft) !== JSON.stringify(saved);

	if (!draft && loadError) {
		return (
			<div className="sw-sysempty" role="alert">
				Could not load settings: {loadError}{' '}
				<button type="button" className="sw-btn sw-btn--ghost" onClick={() => setLoadAttempt(n => n + 1)}>
					↻ retry
				</button>
			</div>
		);
	}
	if (!draft) return <div className="loading">Loading settings…</div>;

	return (
		<div className="sw-settings">
			<Card title="Display">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Time format</div>
						<div className="sw-set-help">Applies to graphs, event timestamps, and debug tables</div>
					</div>
					<div className="sw-set-control">
						<Button variant={hour12 ? 'primary' : 'secondary'} onClick={() => setHour12(true)}>
							12h
						</Button>
						<Button variant={!hour12 ? 'primary' : 'secondary'} onClick={() => setHour12(false)}>
							24h
						</Button>
					</div>
				</div>
			</Card>

			<Card title="Polling">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Poll interval</div>
						<div className="sw-set-help">How often to query each drive's power state</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={5}
							max={300}
							step={5}
							className="sw-input"
							value={draft.poll_interval_seconds}
							onChange={e => set('poll_interval_seconds', parseInt(e.target.value) || 30)}
						/>
						<span className="sw-unit">seconds</span>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Heartbeat interval</div>
						<div className="sw-set-help">
							How often the poll loop stamps a liveness heartbeat for the sidebar indicator
						</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={1}
							max={60}
							step={1}
							className="sw-input"
							value={draft.ping_interval_seconds}
							onChange={e => set('ping_interval_seconds', parseInt(e.target.value) || 5)}
						/>
						<span className="sw-unit">seconds</span>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">EPC timer recheck</div>
						<div className="sw-set-help">
							How long a drive's power-timer reading stays good before it is read again. Only a reboot or a TrueNAS disk
							change moves these, so raising it costs nothing; the re-read runs in the background and never wakes a
							sleeping drive.
						</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={1}
							max={720}
							step={1}
							className="sw-input"
							value={draft.epc_recheck_hours}
							onChange={e => set('epc_recheck_hours', parseInt(e.target.value) || 6)}
						/>
						<span className="sw-unit">hours</span>
					</div>
				</div>
			</Card>

			<Card title="Wake Attribution">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Enable fatrace</div>
						<div className="sw-set-help">Track which processes wake sleeping drives</div>
					</div>
					<div className="sw-set-control">
						<Toggle checked={draft.fatrace_enabled} onChange={v => set('fatrace_enabled', v)} />
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Attribution window</div>
						<div className="sw-set-help">Time window around a wake to search for writes</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={1}
							max={60}
							step={1}
							className="sw-input"
							value={draft.attribution_window_seconds}
							onChange={e => set('attribution_window_seconds', parseInt(e.target.value) || 5)}
							disabled={!draft.fatrace_enabled}
						/>
						<span className="sw-unit">seconds</span>
					</div>
				</div>
			</Card>

			<Card title="Continuous IO Attribution">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Track pool activity</div>
						<div className="sw-set-help">
							Record read/write activity at the pool level as activity sessions — answers "what's keeping this pool busy
							/ why won't it sleep?" Off by default; adds no probe overhead until enabled.
						</div>
					</div>
					<div className="sw-set-control">
						<Toggle
							checked={draft.continuous_attribution_enabled}
							onChange={v => set('continuous_attribution_enabled', v)}
						/>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Sample interval</div>
						<div className="sw-set-help">How often to drain new IO events into activity sessions</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={1}
							max={60}
							step={1}
							className="sw-input"
							value={draft.continuous_sample_interval_seconds}
							onChange={e => set('continuous_sample_interval_seconds', parseInt(e.target.value) || 10)}
							disabled={!draft.continuous_attribution_enabled}
						/>
						<span className="sw-unit">seconds</span>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Session gap</div>
						<div className="sw-set-help">
							Idle gap that ends a session; activity within the gap extends one session, a longer pause starts a new one
						</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={10}
							max={3600}
							step={10}
							className="sw-input"
							value={draft.session_gap_seconds}
							onChange={e => set('session_gap_seconds', parseInt(e.target.value) || 120)}
							disabled={!draft.continuous_attribution_enabled}
						/>
						<span className="sw-unit">seconds</span>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Session retention</div>
						<div className="sw-set-help">
							How long to keep activity sessions — kept short, this data is dense (0 = keep forever)
						</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={0}
							max={365}
							step={1}
							className="sw-input"
							value={draft.continuous_retention_days}
							onChange={e => {
								const n = parseInt(e.target.value);
								set('continuous_retention_days', Number.isNaN(n) ? 0 : n);
							}}
							disabled={!draft.continuous_attribution_enabled}
						/>
						<span className="sw-unit">days</span>
					</div>
				</div>
			</Card>

			<Card title="Data">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Retention period</div>
						<div className="sw-set-help">How long to keep state history and wake events (0 = keep forever)</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={0}
							max={3650}
							step={1}
							className="sw-input"
							value={draft.retention_days}
							onChange={e => {
								const n = parseInt(e.target.value);
								set('retention_days', Number.isNaN(n) ? 0 : n);
							}}
						/>
						<span className="sw-unit">days</span>
					</div>
				</div>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Platter I/O retention</div>
						<div className="sw-set-help">
							How long to keep each drive's per-minute disk I/O — dense, a row per drive per minute
						</div>
					</div>
					<div className="sw-set-control">
						<input
							type="number"
							min={1}
							max={365}
							step={1}
							className="sw-input"
							value={draft.platter_io_retention_days}
							onChange={e => {
								const n = parseInt(e.target.value);
								set('platter_io_retention_days', Number.isNaN(n) || n < 1 ? 1 : n);
							}}
						/>
						<span className="sw-unit">days</span>
					</div>
				</div>
			</Card>

			<Card title="System Patches">
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Show System Patches</div>
						<div className="sw-set-help">
							Fixes for the NAS that SpinWatch offers when it has measured the problem they solve. Switched off, the
							page and its menu entry are hidden.
						</div>
					</div>
					<div className="sw-set-control">
						<Toggle
							checked={draft.system_changes_enabled}
							onChange={v => set('system_changes_enabled', v)}
							label="Show System Patches"
						/>
					</div>
				</div>
				<StoredWriteKey key={connectionRevision} />
			</Card>

			<div className="sw-set-actions">
				<Button variant="primary" onClick={save} disabled={!dirty || status === 'saving'}>
					{status === 'saving' ? 'Saving…' : 'Save'}
				</Button>
				<Button variant="secondary" onClick={cancel} disabled={!dirty}>
					Cancel
				</Button>
				{status === 'saved' && <span className="sw-set-status sw-set-status--ok">Saved</span>}
				{status === 'error' && <span className="sw-set-status sw-set-status--alert">Save failed</span>}
			</div>

			<PoolsCard />
			<PlatformCard onConnectionChange={() => setConnectionRevision(revision => revision + 1)} />
			<LogLevelCard />
			<AccountCard />
			<ApiKeysCard />
			<DatabaseCard />
		</div>
	);
}
