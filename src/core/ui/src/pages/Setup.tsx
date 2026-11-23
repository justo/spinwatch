import { useState, type FormEvent } from 'react';
import { setup as setupApi } from '../api';
import { useAuth } from '../hooks/useAuth';
import { PlatformCard } from '../components/PlatformCard';
import { Button } from '../components/ui/Button';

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

				{error && (
					<div className="sw-login-error" role="alert">
						{error}
					</div>
				)}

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

export function ConnectPlatform({ onDone }: { onDone: () => void }) {
	const [personal, setPersonal] = useState(false);
	const [configured, setConfigured] = useState(false);

	return (
		<div className="sw-setup-page">
			<div className="sw-setup-column">
				<Brand caption="first run · step 2 of 2" />

				<p className="sw-setup-lede">
					SpinWatch reads your drives, pools and apps from TrueNAS' middleware API, so it needs an API key.
				</p>

				<div className="sw-setup-steps">
					<p className="sw-setup-note">
						Both take about the same effort. A key for your own admin user can write to your NAS; a read-only one cannot
						— and an exported SpinWatch database contains this key, so read-only limits what that file is worth.
					</p>

					<div className="sw-tabs" role="tablist" aria-label="Ways to create the key">
						<KeyTab label="Read-only key" selected={!personal} onSelect={() => setPersonal(false)} />
						<KeyTab label="Personal key" selected={personal} onSelect={() => setPersonal(true)} />
					</div>

					{personal ? (
						<ol role="tabpanel" aria-label="Personal key">
							<li>
								Profile menu → <strong>My API Keys</strong> → <strong>Add</strong>.
							</li>
							<li>
								Name it and leave <strong>Username</strong> as your own.
							</li>
							<li>Copy the key — TrueNAS shows the secret once — and paste it below.</li>
						</ol>
					) : (
						<>
							<ol role="tabpanel" aria-label="Read-only key">
								<li>
									<strong>Credentials → Users → Add</strong> — name it <code>spinwatch</code>, tick{' '}
									<strong>TrueNAS Access</strong> and set the role to <strong>Readonly Admin</strong>. Untick{' '}
									<strong>SMB Access</strong> and tick <strong>Disable Password</strong>.
								</li>
								<li>
									Profile menu → <strong>My API Keys</strong> → <strong>Add</strong> — choose that user under{' '}
									<strong>Username</strong>. Paste the key below with that username.
								</li>
							</ol>
							<p className="sw-setup-note">
								Step 1 puts the user in <code>truenas_readonly_administrators</code> for you. TrueNAS 25.04 has no{' '}
								<strong>TrueNAS Access</strong>: tick <strong>Disable Password</strong> and choose that group under{' '}
								<strong>Auxiliary Groups</strong> instead. The Username dropdown lists only users with a role — if yours
								is missing, that is why.
							</p>
						</>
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
