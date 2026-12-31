import { useEffect, useState } from 'react';
import type { AlertSeverity, NotificationSettings } from '@spinwatch/shared';
import { api } from '../api';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { ActionError, RequestError } from './ui/RequestError';

const MINIMUMS: { value: AlertSeverity; label: string }[] = [
	{ value: 'info', label: 'All alerts' },
	{ value: 'warn', label: 'Warnings and critical' },
	{ value: 'critical', label: 'Critical only' },
];

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The topic URL is write-only (#38), so a saved one shows as an empty field that says so.
export function NotificationsCard({ onUnsavedChange }: { onUnsavedChange?: (unsaved: boolean) => void }) {
	const [saved, setSaved] = useState<NotificationSettings | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const [url, setUrl] = useState('');
	const [minimum, setMinimum] = useState<AlertSeverity>('warn');
	const [busy, setBusy] = useState<'save' | 'test' | 'off' | null>(null);
	const [confirmOff, setConfirmOff] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	function apply(next: NotificationSettings) {
		setSaved(next);
		setMinimum(next.min_severity);
		setUrl('');
	}

	useEffect(() => {
		setLoadError(null);
		api
			.getNotifications()
			.then(body => {
				// Settings must not white-screen on a malformed body.
				if (typeof body?.configured !== 'boolean') throw new Error('unexpected response');
				apply(body);
			})
			.catch(e => setLoadError(reason(e)));
	}, [loadAttempt]);

	async function run(kind: 'save' | 'test' | 'off', action: () => Promise<string>) {
		if (busy) return;
		setBusy(kind);
		setConfirmOff(false);
		setError(null);
		setNotice(null);
		try {
			setNotice(await action());
		} catch (e) {
			setError(reason(e));
		} finally {
			setBusy(null);
		}
	}

	function edited() {
		setError(null);
		setNotice(null);
	}

	const dirty = saved !== null && (url.trim() !== '' || (saved.configured && minimum !== saved.min_severity));

	useEffect(() => {
		onUnsavedChange?.(dirty);
	}, [onUnsavedChange, dirty]);

	const save = () =>
		run('save', async () => {
			apply(await api.saveNotifications({ min_severity: minimum, ...(url.trim() && { url: url.trim() }) }));
			return 'Saved';
		});
	const test = () =>
		run('test', async () => {
			await api.testNotification();
			return 'Test sent';
		});
	const turnOff = () =>
		run('off', async () => {
			apply(await api.deleteNotifications());
			return 'Notifications are off';
		});

	return (
		<Card title="Notifications" id="notifications">
			{loadError && (
				<RequestError retry={() => setLoadAttempt(n => n + 1)}>
					Could not load notification settings: {loadError}
				</RequestError>
			)}
			{!saved && !loadError && <div className="sw-set-help">Loading notification settings…</div>}
			{saved && (
				<div className="sw-set-help">
					Send new alerts to an ntfy topic. Messages can include pool, drive and process names and dataset paths. Use a
					private topic and keep the URL secret.
				</div>
			)}
			{saved && (
				<form
					className="sw-platform-form"
					onSubmit={e => {
						e.preventDefault();
						if (dirty) void save();
					}}
				>
					<label className="sw-platform-field">
						<span className="sw-set-label">Topic URL</span>
						<input
							className="sw-input sw-platform-input"
							type="password"
							autoComplete="off"
							spellCheck={false}
							value={url}
							readOnly={busy !== null}
							placeholder={saved.configured ? 'Saved. Enter a new one to replace it' : 'https://ntfy.sh/your-topic'}
							onChange={e => {
								edited();
								setUrl(e.target.value);
							}}
						/>
					</label>
					<label className="sw-platform-field">
						<span className="sw-set-label">Send</span>
						<select
							className="sw-input sw-platform-input"
							value={minimum}
							disabled={busy !== null}
							onChange={e => {
								edited();
								setMinimum(e.target.value as AlertSeverity);
							}}
						>
							{MINIMUMS.map(m => (
								<option key={m.value} value={m.value}>
									{m.label}
								</option>
							))}
						</select>
					</label>
					<div className="sw-platform-actions">
						<Button type="submit" variant="primary" disabled={!dirty || busy !== null}>
							{busy === 'save' ? 'Saving…' : 'Save notifications'}
						</Button>
						{saved.configured && !confirmOff && (
							<>
								<Button
									type="button"
									disabled={dirty || busy !== null}
									title={dirty ? 'Save your changes first' : undefined}
									onClick={() => void test()}
								>
									{busy === 'test' ? 'Sending…' : 'Send test'}
								</Button>
								<Button type="button" variant="ghost" disabled={busy !== null} onClick={() => setConfirmOff(true)}>
									Turn off
								</Button>
							</>
						)}
						{confirmOff && (
							<>
								<span className="sw-set-help">This forgets the topic URL.</span>
								<Button type="button" onClick={() => void turnOff()}>
									Confirm
								</Button>
								<Button type="button" variant="ghost" onClick={() => setConfirmOff(false)}>
									Cancel
								</Button>
							</>
						)}
						{error && <ActionError>{error}</ActionError>}
						<span role="status" className="sw-set-status sw-set-status--ok">
							{notice}
						</span>
					</div>
				</form>
			)}
		</Card>
	);
}
