import { useState, type FormEvent } from 'react';
import { useAuth } from '../hooks/useAuth';
import { HttpError, SessionExpiredError } from '../api';
import { ActionError } from '../components/ui/RequestError';

export default function Login() {
	const { login, logoutFailed } = useAuth();
	const [username, setUsername] = useState('');
	const [password, setPassword] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		setError(null);
		setBusy(true);
		try {
			await login(username, password);
		} catch (error) {
			setError(
				error instanceof SessionExpiredError
					? 'Invalid username or password.'
					: error instanceof HttpError && error.status === 429
						? error.message
						: 'Could not sign in. Try again.',
			);
			setPassword('');
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="sw-login">
			<form className="sw-login-card" onSubmit={onSubmit}>
				<div className="sw-login-brand">
					<div className="sw-wordmark">
						<span>spin</span>
						<span className="sw-wordmark-accent">watch</span>
					</div>
					<div className="sw-tagline">disk sleep monitor</div>
				</div>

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
						autoComplete="current-password"
						value={password}
						onChange={e => setPassword(e.target.value)}
						required
					/>
				</label>

				{(error || logoutFailed) && (
					<ActionError className="sw-login-error">{error ?? 'Could not end the session on the server.'}</ActionError>
				)}

				<button className="sw-btn sw-btn--primary" type="submit" disabled={busy}>
					{busy ? 'Signing in…' : 'Sign in'}
				</button>
			</form>
		</div>
	);
}
