import { useEffect, useRef, useState } from 'react';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';
import {
	api,
	HttpError,
	type PlatformKey,
	type PlatformPrivilege,
	type PlatformState,
	type PlatformStatus,
} from '../api';
import { keyExpiry, expiryPhrase } from '../lib/platformKey';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { Badge } from './ui/Badge';
import { ActionError } from './ui/RequestError';

// The TrueNAS API key form (#242), used both in Settings and as step 2 of first
// run (#243). The key is write-only, so a configured credential shows its host
// and user with an empty key field, never a mask standing in for one.

const STATES: Record<string, { tone: 'ok' | 'warn' | 'alert' | 'info' | 'neutral'; label: string; help: string }> = {
	connected: { tone: 'ok', label: 'Connected', help: 'The probe is talking to middlewared.' },
	connecting: { tone: 'info', label: 'Connecting', help: 'The probe is establishing the connection.' },
	disabled: { tone: 'neutral', label: 'No credential', help: 'The probe has no API key yet.' },
	unreachable: {
		tone: 'warn',
		label: 'Unreachable',
		help: 'SpinWatch is retrying. If the NAS address or web UI port changed, update the address above.',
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

// This NAS from inside the probe's container; the address field is offered only
// when it does not answer, and the probe refuses any address that is not this NAS.
const DEFAULT_HOST = 'host.docker.internal';
const EMPTY_FORM = { host: DEFAULT_HOST, username: '', api_key: '', tls_skip_verify: true };
const ASK_HOST_CODES = new Set(['unreachable', 'not_this_nas']);

export type KeyState = 'idle' | 'unsaved' | 'testing';

export function PlatformCard({
	onCredentialChange,
	onConnectionChange,
	onKeyStateChange,
}: {
	onCredentialChange?: (configured: boolean) => void;
	onConnectionChange?: () => void;
	onKeyStateChange?: (state: KeyState) => void;
} = {}) {
	const { hour12 } = useTimeFormat();
	const [status, setStatus] = useState<PlatformStatus | null>(null);
	const [form, setForm] = useState(EMPTY_FORM);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);
	const [askHost, setAskHost] = useState(false);
	const [writeKey, setWriteKey] = useState<RemedyWriteKeyInfo>({ configured: false });
	const [settling, setSettling] = useState(false);
	// Held apart from the probe's own report, which only catches up next tick.
	const [saved, setSaved] = useState<PlatformPrivilege | undefined>(undefined);
	const [savedKey, setSavedKey] = useState<PlatformKey | undefined>(undefined);
	const mounted = useRef(true);
	// Re-armed on every mount, not just the first: StrictMode's simulated
	// unmount would otherwise leave the ref false for the real one, and every
	// later read would be discarded.
	useEffect(() => {
		mounted.current = true;
		return () => void (mounted.current = false);
	}, []);

	function apply(next: PlatformStatus) {
		if (!mounted.current) return;
		setStatus(next);
		// Prefill host and user from what is stored so replacing a key means
		// typing only the key.
		const stored = next.credential;
		if (stored) {
			setForm(f => ({ ...f, host: stored.host, username: stored.username, tls_skip_verify: stored.tlsSkipVerify }));
		}
	}

	function load() {
		api
			.getPlatformStatus()
			.then(apply)
			.catch(() => setError('Failed to load platform status'));
		// First-run setup has no write key and may not serve the route yet.
		api
			.getRemedyWriteKey()
			.then(key => mounted.current && setWriteKey(key))
			.catch(() => {
				// Optional row: a failed read leaves it hidden.
			});
	}
	useEffect(load, []);

	// A saved key reaches the probe in about a second, and `connecting` is what
	// it reports meanwhile — so one read straight after the save catches the
	// state before the verdict, and the card looks like the save did nothing.
	async function settle() {
		setSettling(true);
		try {
			for (let attempt = 0; attempt < 12 && mounted.current; attempt++) {
				const next = await api.getPlatformStatus().catch(() => null);
				if (next) {
					apply(next);
					if (next.probe && next.probe.state !== 'connecting') return;
				}
				await new Promise(resolve => setTimeout(resolve, 1000));
			}
		} finally {
			if (mounted.current) setSettling(false);
		}
	}

	useEffect(() => {
		if (status) onCredentialChange?.(status.credential !== null);
	}, [status, onCredentialChange]);

	function editForm(patch: Partial<typeof EMPTY_FORM>) {
		setNotice(null);
		setForm(f => ({ ...f, ...patch }));
	}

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
			onConnectionChange?.();
			// Saved either way — the poll loop replays it, so a probe that is down
			// right now picks it up on its own.
			const text = result.delivered
				? 'Key saved and installed on the probe.'
				: `Key saved. The probe has not taken it yet${result.probe_error ? ` (${result.probe_error})` : ''}.`;
			setNotice({ tone: 'ok', text });
			setAskHost(false);
			setSaved(result.privilege);
			setSavedKey(result.key);
			setForm(f => ({ ...f, api_key: '' }));
			api
				.getRemedyWriteKey()
				.then(key => mounted.current && setWriteKey(key))
				.catch(() => {
					// The key was saved; preserve the previous write-key display until status reloads.
				});
			await settle();
		} catch (e) {
			if (e instanceof HttpError && e.code && ASK_HOST_CODES.has(e.code)) setAskHost(true);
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
			onConnectionChange?.();
			setSaved(undefined);
			setSavedKey(undefined);
			setForm(EMPTY_FORM);
			setWriteKey({ configured: false });
			// Unlike a save, nothing replays a clear: core's copy is already gone, so
			// a probe that missed this keeps authenticating until it restarts.
			setNotice(
				result.delivered
					? { tone: 'ok', text: 'Key forgotten, and the probe told to stop using it.' }
					: {
							tone: 'warn',
							text: `Key forgotten here, but the probe was not told${result.probe_error ? ` (${result.probe_error})` : ''}. It keeps using the old key until it restarts.`,
						},
			);
			load();
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Failed to forget the key');
		}
	}

	const privilege = saved ?? status?.probe?.privilege;
	const expiry = keyExpiry(savedKey ?? status?.probe?.key);
	const probeState = status?.probe ? describe(status.probe.state) : null;
	const canSave = form.username.trim() !== '' && form.api_key !== '' && !busy;
	const stored = status?.credential;
	const unsaved =
		!notice &&
		(form.api_key !== '' || form.username !== (stored?.username ?? '') || form.host !== (stored?.host ?? DEFAULT_HOST));
	const keyState: KeyState = busy && !notice ? 'testing' : unsaved ? 'unsaved' : 'idle';
	useEffect(() => {
		onKeyStateChange?.(keyState);
	}, [onKeyStateChange, keyState]);
	const showHost =
		askHost ||
		form.host.trim() !== DEFAULT_HOST ||
		(!!stored && stored.host !== DEFAULT_HOST) ||
		status?.probe?.state === 'unreachable';

	return (
		<Card title="TrueNAS Platform">
			{privilege && <PrivilegeAdvisory privilege={privilege} revision={status?.credential?.revision} />}

			{status?.credential && (
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Stored key</div>
						<div className="sw-set-help sw-platform-stored">
							<code>{status.credential.username}</code> at <code>{status.credential.host}</code> · saved{' '}
							{fmtDatetime(status.credential.updatedAt, hour12)}
							{confirmClear && writeKey.configured && ' · This also deletes the write key.'}
							{confirmClear && (
								<>
									<br />
									Forgetting removes SpinWatch’s copy only. Revoke the key in TrueNAS as well to end it.
								</>
							)}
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

			{expiry && (
				<div className="sw-set-row">
					<div>
						<div className="sw-set-label">Key expiry</div>
						<div className="sw-set-help">
							{expiry.expired
								? `This key expired on ${fmtDatetime(expiry.at.getTime() / 1000, hour12)}. SpinWatch can no longer read the platform.`
								: `This key ${expiryPhrase(expiry)}, on ${fmtDatetime(expiry.at.getTime() / 1000, hour12)}.`}
							{expiry.warn && !expiry.expired && ' Create a replacement in TrueNAS and save it here before then.'}
						</div>
					</div>
					<div className="sw-set-control">
						<Badge tone={expiry.expired ? 'alert' : expiry.warn ? 'warn' : 'ok'}>
							{expiry.expired ? 'Expired' : expiryPhrase(expiry).replace('expires ', '')}
						</Badge>
					</div>
				</div>
			)}

			<div className="sw-platform-form">
				{showHost && (
					<label className="sw-platform-field">
						<span className="sw-set-label">TrueNAS address</span>
						<span className="sw-set-help">
							Enter this NAS’s IP and the TrueNAS web UI port, for example 192.0.2.10:8443. Bypass any reverse proxy.
						</span>
						<input
							className="sw-input sw-platform-input"
							type="text"
							value={form.host}
							readOnly={busy}
							placeholder="192.0.2.10:8443"
							onChange={e => editForm({ host: e.target.value })}
						/>
					</label>
				)}

				<label className="sw-platform-field">
					<span className="sw-set-label">API key user</span>
					<input
						className="sw-input sw-platform-input"
						type="text"
						value={form.username}
						readOnly={busy}
						placeholder="spinwatch"
						onChange={e => editForm({ username: e.target.value })}
					/>
				</label>

				<label className="sw-platform-field">
					<span className="sw-set-label">API key</span>
					<input
						id="platform-key"
						className="sw-input sw-platform-input"
						type="password"
						autoComplete="off"
						value={form.api_key}
						readOnly={busy}
						placeholder="1-…"
						onChange={e => editForm({ api_key: e.target.value })}
						onKeyDown={e => e.key === 'Enter' && canSave && void save()}
					/>
				</label>

				<div className="sw-platform-actions">
					<Button variant="primary" onClick={save} disabled={!busy && !canSave} aria-disabled={busy || undefined}>
						{busy ? 'Testing…' : status?.credential ? 'Replace and test' : 'Save and test'}
					</Button>
					{error && <ActionError>{error}</ActionError>}
					<span role="status" className={`sw-set-status sw-set-status--${notice?.tone ?? 'warn'}`}>
						{notice?.text ?? (!error && keyState === 'unsaved' && 'Key not saved yet')}
					</span>
				</div>
			</div>

			<div className="sw-set-row">
				<div>
					<div className="sw-set-label">Connection</div>
					<div className="sw-set-help">
						{settling ? 'Installing the key on the probe…' : probeState ? probeState.help : 'Nothing reported yet.'}
					</div>
				</div>
				<div className="sw-set-control">
					{settling ? (
						<Badge tone="info">Connecting</Badge>
					) : probeState ? (
						<Badge tone={probeState.tone}>{probeState.label}</Badge>
					) : (
						<Badge>Unknown</Badge>
					)}
				</div>
			</div>

			{status?.probe && status.probe.capabilities.length > 0 && (
				<div className="sw-platform-methods">
					<div className="sw-set-label">Available methods</div>
					<div className="sw-platform-caps">
						{status.probe.capabilities.map(name => (
							<code key={name}>{name}</code>
						))}
					</div>
				</div>
			)}
		</Card>
	);
}

// Keyed by the credential's revision so a replaced key gets a fresh hearing —
// dismissing "this key is over-privileged" must not silence the next one.
const DISMISS_KEY = 'sw.platform.advisory.dismissed';

function readDismissed(): string | null {
	try {
		return localStorage.getItem(DISMISS_KEY);
	} catch {
		return null;
	}
}

function PrivilegeAdvisory({ privilege, revision }: { privilege: PlatformPrivilege; revision?: number }) {
	const [dismissed, setDismissed] = useState(readDismissed);
	const degraded = privilege.missing_optional_roles ?? [];
	if (!privilege.full_admin && degraded.length === 0) return null;
	// Undismissable until there is a revision to pin it to — during setup, where
	// the credential has not been saved yet and the advice is the point.
	const token = revision === undefined ? null : String(revision);
	if (token !== null && dismissed === token) return null;

	function dismiss() {
		if (token === null) return;
		try {
			localStorage.setItem(DISMISS_KEY, token);
		} catch {
			// A browser refusing storage costs the memory of the dismissal, not
			// the dismissal itself.
		}
		setDismissed(token);
	}

	return (
		<div className="sw-platform-advisory" role="note">
			<div className="sw-platform-advisory-text">
				{privilege.full_admin ? (
					<>
						This is an <strong>admin key</strong>: it can change anything on your NAS. SpinWatch changes something only
						when you apply a fix, but a copy of its database holds the key. A Readonly Admin key is safer.
					</>
				) : (
					<>
						This key is missing <code>{degraded.join(', ')}</code>. SpinWatch works without them; the features that read
						those areas stay empty.
					</>
				)}
			</div>
			{token !== null && (
				<button type="button" className="sw-platform-advisory-dismiss" onClick={dismiss} aria-label="Dismiss">
					×
				</button>
			)}
		</div>
	);
}
