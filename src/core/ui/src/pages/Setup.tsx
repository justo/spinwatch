import { useState, type FormEvent } from 'react';
import { setup as setupApi } from '../api';
import { useAuth } from '../hooks/useAuth';
import { PlatformCard } from '../components/PlatformCard';
import { Button } from '../components/ui/Button';

// First run (#243). Step 1 claims the instance; step 2 connects it to TrueNAS.
// The order is the point: an API key is a real credential, so the page that
// accepts it must not be reachable by an anonymous visitor.

function Brand({ caption }: { caption: string }) {
	return (
		<div className="sw-login-brand">
			<div className="sw-wordmark">
				<span>spin</span>
				<span className="sw-wordmark-accent">watch</span>
			</div>
			<div className="sw-tagline">{caption}</div>
		</div>
	);
}

export function CreateAdmin() {
	const { refresh } = useAuth();
	const [username, setUsername] = useState('');
	const [password, setPassword] = useState('');
	const [confirm, setConfirm] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		if (password !== confirm) {
			setError('The two passwords do not match.');
			return;
		}
		setError(null);
		setBusy(true);
		try {
			await setupApi.createAccount(username, password);
			await refresh();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Could not create the account.');
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="sw-login">
			<form className="sw-login-card sw-setup-card" onSubmit={onSubmit}>
				<Brand caption="first run · step 1 of 2" />

				<p className="sw-setup-lede">
					Create the administrator account for this SpinWatch. Whoever reaches this page first claims the instance, so
					do it now rather than later.
				</p>

				<label className="sw-login-field">
					<span className="eyebrow">Username</span>
					<input
						className="sw-input"
						type="text"
						autoComplete="username"
						value={username}
						onChange={e => setUsername(e.target.value)}
						autoFocus
						required
					/>
				</label>

				<label className="sw-login-field">
					<span className="eyebrow">Password</span>
					<input
						className="sw-input"
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={e => setPassword(e.target.value)}
						minLength={8}
						required
					/>
				</label>

				<label className="sw-login-field">
					<span className="eyebrow">Confirm password</span>
					<input
						className="sw-input"
						type="password"
						autoComplete="new-password"
						value={confirm}
						onChange={e => setConfirm(e.target.value)}
						required
					/>
				</label>

				{error && (
					<div className="sw-login-error" role="alert">
						{error}
					</div>
				)}

				<p className="sw-setup-note">
					There is no email reset. If you lose this password, set <code>AUTH_RESET=1</code> on the container and restart
					it — that returns the app to this page and clears the TrueNAS key with it.
				</p>

				<button className="sw-btn sw-btn--primary" type="submit" disabled={busy}>
					{busy ? 'Creating…' : 'Create account'}
				</button>
			</form>
		</div>
	);
}

// Step 2 reuses the Settings card rather than a second copy of the same form:
// entering the key, its validation errors and the connection state are the same
// job in both places.
export function ConnectPlatform({ onDone }: { onDone: () => void }) {
	const [showHardening, setShowHardening] = useState(false);
	const [configured, setConfigured] = useState(false);

	return (
		<div className="sw-setup-page">
			<div className="sw-setup-column">
				<Brand caption="first run · step 2 of 2" />

				<p className="sw-setup-lede">
					SpinWatch reads your drives, pools and apps from TrueNAS' middleware API. It needs an API key to do that —
					without one there is nothing to show.
				</p>

				<div className="sw-setup-steps">
					<div className="sw-set-label">Creating a key in TrueNAS</div>
					<ol>
						<li>
							Open <strong>API Keys</strong> — under Credentials in the sidebar on 25.10, and in the top-right user menu
							on some releases.
						</li>
						<li>Add a key, name it something you will recognise, and set an expiry if you want one.</li>
						<li>Copy it — TrueNAS shows the secret once — and paste it below.</li>
					</ol>
					<p className="sw-setup-note">
						A key for your admin user works and SpinWatch will accept it. A key scoped to <code>READONLY_ADMIN</code> is
						better: it cannot write anything, and an exported SpinWatch database contains this key, so a read-only one
						limits what that file is worth.{' '}
						<button type="button" className="sw-linkish" onClick={() => setShowHardening(v => !v)}>
							{showHardening ? 'Hide' : 'How do I scope one?'}
						</button>
					</p>
					{showHardening && (
						<ol className="sw-setup-hardening">
							<li>
								<strong>Credentials → Groups</strong> — create a group, e.g. <code>spinwatch</code>.
							</li>
							<li>
								<strong>Credentials → Privileges</strong> — create a privilege granting the <code>READONLY_ADMIN</code>{' '}
								role to that group.
							</li>
							<li>
								<strong>Credentials → Users</strong> — create a user in that group, with its password disabled and no
								shell.
							</li>
							<li>Create the API key for that user instead, and enter that user's name below.</li>
						</ol>
					)}
				</div>

				<PlatformCard onCredentialChange={setConfigured} />

				<div className="sw-setup-actions">
					<Button variant="primary" onClick={onDone} disabled={!configured}>
						Continue
					</Button>
					{!configured && <span className="sw-set-help">Save a key above to continue.</span>}
					{configured && <span className="sw-set-help">Checked when you continue.</span>}
				</div>
			</div>
		</div>
	);
}
