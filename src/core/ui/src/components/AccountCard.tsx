import { useState } from 'react';
import { auth } from '../api';
import { useAuth } from '../hooks/useAuth';
import { Card } from './ui/Card';
import { Button } from './ui/Button';

export function AccountCard() {
	const { status } = useAuth();
	const [current, setCurrent] = useState('');
	const [next, setNext] = useState('');
	const [confirm, setConfirm] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);

	const mismatch = confirm !== '' && next !== confirm;
	const ready = current !== '' && next !== '' && next === confirm && !busy;

	async function submit() {
		if (!ready) return;
		setBusy(true);
		setError(null);
		setDone(false);
		try {
			await auth.changePassword(current, next);
			setCurrent('');
			setNext('');
			setConfirm('');
			setDone(true);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	}

	const field = (label: string, value: string, set: (v: string) => void, autoComplete: string) => (
		<label className="sw-db-password">
			<span>{label}</span>
			<input
				className="sw-input sw-platform-input"
				type="password"
				autoComplete={autoComplete}
				value={value}
				onChange={e => {
					set(e.target.value);
					setError(null);
					setDone(false);
				}}
				onKeyDown={e => e.key === 'Enter' && submit()}
			/>
		</label>
	);

	return (
		<Card title="Account">
			<p className="sw-db-intro">
				Signed in as <strong>{status?.user ?? '…'}</strong>. Changing the password signs out every other session,
				including copies of the sign-in cookie. API keys are not affected: after a suspected leak, revoke any you don't
				recognise under API Access.
			</p>
			<div className="sw-account-form">
				{field('Current password', current, setCurrent, 'current-password')}
				{field('New password', next, setNext, 'new-password')}
				{field('Repeat new password', confirm, setConfirm, 'new-password')}
			</div>
			<div className="sw-key-form">
				<Button variant="primary" onClick={submit} disabled={!ready}>
					{busy ? 'Changing…' : 'Change password'}
				</Button>
				{mismatch && <span className="sw-set-status sw-set-status--alert">The new passwords do not match</span>}
				{error && <span className="sw-set-status sw-set-status--alert">{error}</span>}
				{done && <span className="sw-set-status">Password changed. Other sessions were signed out.</span>}
			</div>
		</Card>
	);
}
