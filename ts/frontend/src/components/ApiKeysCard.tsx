import { useEffect, useState } from 'react';
import { api, type ApiKey } from '../api';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Card } from './ui/Card';
import { Button } from './ui/Button';

// Settings card for DB-backed API tokens: list existing keys (name + prefix,
// created / last-used), revoke them, and generate new ones. A freshly created
// token is shown once in a copyable field — it can never be retrieved again.
export function ApiKeysCard() {
	const { hour12 } = useTimeFormat();
	const [keys, setKeys] = useState<ApiKey[] | null>(null);
	const [name, setName] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The one-time plaintext token, held only in component state until dismissed.
	const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
	const [copied, setCopied] = useState(false);
	const [confirmId, setConfirmId] = useState<number | null>(null);

	function load() {
		api
			.getApiKeys()
			.then(setKeys)
			.catch(() => setError('Failed to load API keys'));
	}
	useEffect(load, []);

	async function create() {
		const n = name.trim();
		if (!n || busy) return;
		setBusy(true);
		setError(null);
		try {
			const created = await api.createApiKey(n);
			setFresh({ name: created.name, token: created.token });
			setCopied(false);
			setName('');
			load();
		} catch {
			setError('Failed to create key');
		} finally {
			setBusy(false);
		}
	}

	async function remove(id: number) {
		setConfirmId(null);
		setError(null);
		try {
			await api.deleteApiKey(id);
			load();
		} catch {
			setError('Failed to revoke key');
		}
	}

	async function copy() {
		if (!fresh) return;
		try {
			await navigator.clipboard?.writeText(fresh.token);
			setCopied(true);
		} catch {
			setCopied(false);
		}
	}

	return (
		<Card title="API Access">
			<p className="sw-key-intro">
				Tokens for scripts and programmatic access. Send as <code>Authorization: Bearer &lt;token&gt;</code> or{' '}
				<code>X-API-Key: &lt;token&gt;</code>.
			</p>

			{fresh && (
				<div className="sw-key-reveal">
					<div className="sw-key-reveal__label">
						New token for <strong>{fresh.name}</strong> — copy it now, it won't be shown again.
					</div>
					<div className="sw-key-reveal__row">
						<input className="sw-input sw-key-token" readOnly value={fresh.token} onFocus={e => e.target.select()} />
						<Button variant="primary" onClick={copy}>
							{copied ? 'Copied' : 'Copy'}
						</Button>
						<Button variant="ghost" onClick={() => setFresh(null)}>
							Done
						</Button>
					</div>
				</div>
			)}

			<div className="sw-keys">
				{keys == null ? (
					<div className="sw-key-empty">Loading…</div>
				) : keys.length === 0 ? (
					<div className="sw-key-empty">No API keys yet.</div>
				) : (
					keys.map(k => (
						<div className="sw-key-row" key={k.id}>
							<div className="sw-key-meta">
								<div className="sw-key-name">{k.name}</div>
								<div className="sw-key-sub">
									<code>{k.prefix}…</code> · created {fmtDatetime(k.created_at, hour12)} · last used{' '}
									{k.last_used_at ? fmtDatetime(k.last_used_at, hour12) : 'never'}
								</div>
							</div>
							{confirmId === k.id ? (
								<div className="sw-set-control">
									<Button variant="primary" onClick={() => remove(k.id)}>
										Confirm
									</Button>
									<Button variant="ghost" onClick={() => setConfirmId(null)}>
										Cancel
									</Button>
								</div>
							) : (
								<Button variant="secondary" onClick={() => setConfirmId(k.id)}>
									Revoke
								</Button>
							)}
						</div>
					))
				)}
			</div>

			<div className="sw-key-form">
				<input
					className="sw-input sw-key-name-input"
					type="text"
					placeholder="Key name (e.g. backup-script)"
					value={name}
					maxLength={100}
					onChange={e => setName(e.target.value)}
					onKeyDown={e => e.key === 'Enter' && create()}
				/>
				<Button variant="primary" onClick={create} disabled={!name.trim() || busy}>
					{busy ? 'Generating…' : 'Generate key'}
				</Button>
				{error && <span className="sw-set-status sw-set-status--alert">{error}</span>}
			</div>
		</Card>
	);
}
