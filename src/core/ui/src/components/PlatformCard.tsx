import { useEffect, useState } from 'react';
import { api, type PlatformState, type PlatformStatus } from '../api';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { Toggle } from './ui/Toggle';

// Settings card for the TrueNAS API key (#242) — not the first-run wizard
// (#243). The key is write-only, so a configured credential shows its host and
// user with an empty key field, never a mask standing in for one.

const STATES: Record<string, { tone: 'ok' | 'warn' | 'alert' | 'info' | 'neutral'; label: string; help: string }> = {
	connected: { tone: 'ok', label: 'Connected', help: 'The probe is talking to middlewared.' },
	connecting: { tone: 'info', label: 'Connecting', help: 'The probe is establishing the connection.' },
	disabled: { tone: 'neutral', label: 'No credential', help: 'The probe has no API key yet.' },
	unreachable: {
		tone: 'warn',
		label: 'Unreachable',
		help: 'The key is accepted but the host is not answering. middlewared restarts on every system update — the probe reconnects on its own.',
	},
	unauthenticated: {
		tone: 'alert',
		label: 'Key rejected',
		help: 'The key was revoked, has expired, or its user lost the READONLY_ADMIN role. Enter a new one below.',
	},
};

function describe(state: PlatformState) {
	return (
		STATES[state] ?? { tone: 'neutral' as const, label: state, help: 'This build has no description for that state.' }
	);
}

const EMPTY_FORM = { host: 'host.docker.internal', username: '', api_key: '', tls_skip_verify: true };

export function PlatformCard() {
	const { hour12 } = useTimeFormat();
	const [status, setStatus] = useState<PlatformStatus | null>(null);
	const [form, setForm] = useState(EMPTY_FORM);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);

	function load() {
		api
			.getPlatformStatus()
			.then(next => {
				setStatus(next);
				// Prefill host and user from what is stored so replacing a key means
				// typing only the key.
				if (next.credential) {
					setForm(f => ({
						...f,
						host: next.credential!.host,
						username: next.credential!.username,
						tls_skip_verify: next.credential!.tlsSkipVerify,
					}));
				}
			})
			.catch(() => setError('Failed to load platform status'));
	}
	useEffect(load, []);

	async function save() {
		if (busy) return;
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			const result = await api.savePlatformCredential({
				host: form.host,
				username: form.username,
				api_key: form.api_key,
				tls_skip_verify: form.tls_skip_verify,
				auth_mechanism: 'auto',
			});
			// Saved either way — the poll loop replays it, so a probe that is down
			// right now picks it up on its own.
			setNotice(
				result.delivered
					? { tone: 'ok', text: 'Key saved and installed on the probe.' }
					: {
							tone: 'ok',
							text: `Key saved. The probe has not taken it yet${result.probe_error ? ` — ${result.probe_error}` : ''}.`,
						},
			);
			setForm(f => ({ ...f, api_key: '' }));
			load();
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Failed to save the key');
		} finally {
			setBusy(false);
		}
	}

	async function clear() {
		setConfirmClear(false);
		setError(null);
		setNotice(null);
		try {
			const result = await api.deletePlatformCredential();
			setForm(EMPTY_FORM);
			// Unlike a save, nothing replays a clear: core's copy is already gone, so
			// a probe that missed this keeps authenticating until it restarts.
			setNotice(
				result.delivered
					? { tone: 'ok', text: 'Key forgotten, and the probe told to stop using it.' }
					: {
							tone: 'warn',
							text: `Key forgotten here, but the probe was not told${result.probe_error ? ` — ${result.probe_error}` : ''}. It keeps using the old key until it restarts.`,
						},
			);
			load();
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Failed to forget the key');
		}
	}

	const probeState = status?.probe ? describe(status.probe.state) : null;
	const canSave = form.host.trim() !== '' && form.username.trim() !== '' && form.api_key !== '' && !busy;

	return (
		<Card title="TrueNAS Platform">
			<p className="sw-key-intro">
				SpinWatch reads drive, pool and app configuration from TrueNAS' middleware API using an API key scoped to{' '}
				<code>READONLY_ADMIN</code> — a role that cannot write anything, and can be revoked or expired without touching
				its user's own login.
			</p>

			<div className="sw-set-row">
				<div>
					<div className="sw-set-label">Connection</div>
					<div className="sw-set-help">{probeState ? probeState.help : 'The poll loop has not reported yet.'}</div>
				</div>
				<div className="sw-set-control">
					{probeState ? <Badge tone={probeState.tone}>{probeState.label}</Badge> : <Badge>Unknown</Badge>}
				</div>
			</div>

			{status?.credential && (
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Stored key</div>
						<div className="sw-set-help sw-platform-stored">
							<code>{status.credential.username}</code> at <code>{status.credential.host}</code> · saved{' '}
							{fmtDatetime(status.credential.updatedAt, hour12)}
						</div>
					</div>
					<div className="sw-set-control">
						{confirmClear ? (
							<>
								<Button variant="primary" onClick={clear}>
									Confirm
								</Button>
								<Button variant="ghost" onClick={() => setConfirmClear(false)}>
									Cancel
								</Button>
							</>
						) : (
							<Button variant="secondary" onClick={() => setConfirmClear(true)}>
								Forget
							</Button>
						)}
					</div>
				</div>
			)}

			{status?.probe && status.probe.capabilities.length > 0 && (
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Available methods</div>
						<div className="sw-set-help">
							What this NAS was observed to support. SpinWatch branches on these, never on a release number.
						</div>
					</div>
					<div className="sw-set-control sw-platform-caps">
						{status.probe.capabilities.map(name => (
							<code key={name}>{name}</code>
						))}
					</div>
				</div>
			)}

			<div className="sw-platform-form">
				<label className="sw-platform-field">
					<span className="sw-set-label">TrueNAS host</span>
					<input
						className="sw-input sw-platform-input"
						type="text"
						value={form.host}
						placeholder="host.docker.internal"
						onChange={e => setForm(f => ({ ...f, host: e.target.value }))}
					/>
				</label>

				<label className="sw-platform-field">
					<span className="sw-set-label">API key user</span>
					<input
						className="sw-input sw-platform-input"
						type="text"
						value={form.username}
						placeholder="spinwatch"
						onChange={e => setForm(f => ({ ...f, username: e.target.value }))}
					/>
				</label>

				<label className="sw-platform-field">
					<span className="sw-set-label">{status?.credential ? 'Replacement API key' : 'API key'}</span>
					<input
						className="sw-input sw-platform-input"
						type="password"
						autoComplete="off"
						value={form.api_key}
						placeholder="1-…"
						onChange={e => setForm(f => ({ ...f, api_key: e.target.value }))}
						onKeyDown={e => e.key === 'Enter' && canSave && save()}
					/>
				</label>

				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Skip TLS verification</div>
						<div className="sw-set-help">
							On by default: TrueNAS ships a self-signed certificate. Turn it off only if you have installed one this
							container trusts.
						</div>
					</div>
					<div className="sw-set-control">
						<Toggle
							checked={form.tls_skip_verify}
							onChange={v => setForm(f => ({ ...f, tls_skip_verify: v }))}
							label="Skip TLS verification"
						/>
					</div>
				</div>

				<div className="sw-platform-actions">
					<Button variant="primary" onClick={save} disabled={!canSave}>
						{busy ? 'Saving…' : status?.credential ? 'Replace key' : 'Save key'}
					</Button>
					{notice && <span className={`sw-set-status sw-set-status--${notice.tone}`}>{notice.text}</span>}
					{error && <span className="sw-set-status sw-set-status--alert">{error}</span>}
				</div>
			</div>
		</Card>
	);
}
