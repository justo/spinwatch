import { useState, type FormEvent } from 'react';
import { setup as setupApi } from '../api';
import { useAuth } from '../hooks/useAuth';
import { PlatformCard } from '../components/PlatformCard';
import { Button } from '../components/ui/Button';
import { ActionError } from '../components/ui/RequestError';

// First run (#243). Step 1 must come first: an API key is a real credential, so
// the page taking it cannot be reachable by an anonymous visitor.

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

				<p className="sw-setup-lede">Create the administrator account for this instance.</p>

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

				{error && <ActionError className="sw-login-error">{error}</ActionError>}

				<p className="sw-setup-note">
					There is no email reset. If you lose this password, set <code>AUTH_RESET=1</code> on the container and restart
					it.
				</p>

				<button className="sw-btn sw-btn--primary" type="submit" disabled={busy}>
					{busy ? 'Creating…' : 'Create account'}
				</button>
			</form>
		</div>
	);
}

export function ConnectPlatform({
	onDone,
	connectionError,
}: {
	onDone: () => void;
	connectionError?: React.ReactNode;
}) {
	const [admin, setAdmin] = useState(false);
	const [configured, setConfigured] = useState(false);

	return (
		<div className="sw-setup-page">
			<div className="sw-setup-column">
				<Brand caption="first run · step 2 of 2" />

				<p className="sw-setup-lede">SpinWatch needs a TrueNAS API key. Choose one:</p>
				{connectionError}

				<div className="sw-setup-steps">
					<div className="sw-tabs" role="tablist" aria-label="Which key to use">
						<KeyTab label="Read-only key (recommended)" selected={!admin} onSelect={() => setAdmin(false)} />
						<KeyTab label="Admin key" selected={admin} onSelect={() => setAdmin(true)} />
					</div>
					{admin ? (
						<div role="tabpanel" aria-label="Admin key">
							<p className="sw-setup-note">
								A key for any Full Admin account, such as your own. SpinWatch uses it for everything, including applying
								fixes, so it can change anything on your NAS.
							</p>
							<ol>
								<li>
									Profile menu → <strong>My API Keys</strong> → <strong>Add</strong>. Paste the key below with that
									account’s username.
								</li>
							</ol>
						</div>
					) : (
						<div role="tabpanel" aria-label="Read-only key">
							<p className="sw-setup-note">
								SpinWatch can watch your disks but can’t change anything. To apply a fix later, you’ll add an admin key.
							</p>
							<ol>
								<li>
									<strong>Credentials → Users → Add</strong>. Name it <code>spinwatch</code>, untick{' '}
									<strong>SMB Access</strong>, tick <strong>Disable Password</strong>, and turn on{' '}
									<strong>TrueNAS Access</strong> with the role <strong>Readonly Admin</strong>.
								</li>
								<li>
									Profile menu → <strong>My API Keys</strong> → <strong>Add</strong>, choose that user under{' '}
									<strong>Username</strong>, and paste the key below with that username.
								</li>
							</ol>
							<p className="sw-setup-note">
								TrueNAS 25.04 has no <strong>TrueNAS Access</strong>: add the user to{' '}
								<code>truenas_readonly_administrators</code> under <strong>Auxiliary Groups</strong> instead.
							</p>
						</div>
					)}
				</div>

				<PlatformCard onCredentialChange={setConfigured} />

				<div className="sw-setup-actions">
					<Button variant="primary" onClick={onDone} disabled={!configured}>
						Continue
					</Button>
					{!configured && <span className="sw-set-help">Save a key above to continue.</span>}
				</div>
			</div>
		</div>
	);
}

function KeyTab({ label, selected, onSelect }: { label: string; selected: boolean; onSelect: () => void }) {
	return (
		<button
			type="button"
			role="tab"
			aria-selected={selected}
			className={`sw-tab${selected ? ' sw-tab--on' : ''}`}
			onClick={onSelect}
		>
			{label}
		</button>
	);
}
