import { useRef, useState } from 'react';
import { api } from '../api';
import { useStore } from '../store';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';
import { ActionError } from './ui/RequestError';

type Operation = 'export' | 'import' | 'reset';

// Settings card for the whole-database operations: export a backup, restore
// one, and reset to a fresh install. Each opens a confirmation modal before
// anything happens — none of the three buttons acts on its own click, which
// is why all three can share one unalarming style.
//
// Import and reset end with a full page reload rather than a store refresh.
// They replace every table at once, so the drive list, the timeline, the alert
// feed and the SSE stream are all stale simultaneously; reloading is both
// simpler and more honest than re-fetching each one and hoping nothing was
// missed.
export function DatabaseCard() {
	const [open, setOpen] = useState<Operation | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [file, setFile] = useState<File | null>(null);
	const [password, setPassword] = useState('');
	const fileInput = useRef<HTMLInputElement>(null);

	function openModal(op: Operation) {
		setOpen(op);
		setError(null);
		setNote(null);
		if (op !== 'import') setFile(null);
	}

	function closeModal() {
		if (busy) return;
		setOpen(null);
		setError(null);
		setFile(null);
		setPassword('');
		if (fileInput.current) fileInput.current.value = '';
	}

	async function run(fn: () => Promise<string | null>) {
		setBusy(true);
		setError(null);
		try {
			const message = await fn();
			setOpen(null);
			setNote(message);
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	}

	function confirmExport() {
		return run(async () => {
			const blob = await api.exportDatabase(password);
			setPassword('');
			// Hand the snapshot to the browser as a download.
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `spinwatch-backup-${new Date().toISOString().slice(0, 10)}.db`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			// Revoked on a later task, not inline: the click only *queues* the
			// download, and Firefox and Safari resolve the URL after the current
			// task finishes — revoking synchronously can cancel the download while
			// this code cheerfully reports success.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
			return 'Backup downloaded.';
		});
	}

	// Unsaved Settings edits were made against the database that is now gone.
	function reloadEverything() {
		useStore.getState().dropSettingsEdits();
		window.location.reload();
	}

	function confirmImport() {
		if (!file) return;
		return run(async () => {
			await api.importDatabase(file);
			reloadEverything();
			return null;
		});
	}

	function confirmReset() {
		return run(async () => {
			await api.resetDatabase();
			reloadEverything();
			return null;
		});
	}

	return (
		<>
			<Card title="Database">
				<div className="sw-db-row">
					<div>
						<div className="sw-set-label">Export database</div>
						<div className="sw-set-help">Download a copy, without keys or passwords</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" className="sw-btn--danger-outline" onClick={() => openModal('export')}>
							Export
						</Button>
					</div>
				</div>

				<div className="sw-db-row">
					<div>
						<div className="sw-set-label">Import database</div>
						<div className="sw-set-help">Replace everything with an export</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" className="sw-btn--danger-outline" onClick={() => openModal('import')}>
							Import
						</Button>
					</div>
				</div>

				<div className="sw-db-row sw-db-row--last">
					<div>
						<div className="sw-set-label">Reset database</div>
						<div className="sw-set-help">Erase everything SpinWatch has recorded</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" className="sw-btn--danger-outline" onClick={() => openModal('reset')}>
							Reset
						</Button>
					</div>
				</div>

				{note && <div className="sw-db-note">{note}</div>}
			</Card>

			<Modal
				open={open === 'export'}
				title="Export database?"
				confirmLabel="Export"
				confirmDisabled={!password}
				busy={busy}
				busyLabel="Preparing…"
				onConfirm={confirmExport}
				onCancel={closeModal}
			>
				<p data-note="no-secrets">Drives, history and settings. It does not contain secrets or the admin password.</p>
				<label className="sw-db-password">
					<span>Admin password</span>
					<input
						className="sw-input sw-platform-input"
						type="password"
						autoComplete="current-password"
						value={password}
						onChange={e => {
							setPassword(e.target.value);
							setError(null);
						}}
						onKeyDown={e => e.key === 'Enter' && password && !busy && void confirmExport()}
					/>
				</label>
				{error && <ActionError className="sw-modal__error">{error}</ActionError>}
			</Modal>

			<Modal
				open={open === 'import'}
				title="Import database?"
				danger
				confirmLabel="Replace database"
				confirmDisabled={!file}
				busy={busy}
				busyLabel="Importing…"
				onConfirm={confirmImport}
				onCancel={closeModal}
			>
				<p>
					<strong>Replaces every record.</strong> Keys and sign-in are kept. A backup is saved first.
				</p>
				<input
					ref={fileInput}
					className="sw-input sw-db-file"
					type="file"
					accept=".db,.sqlite,.sqlite3,application/vnd.sqlite3,application/octet-stream"
					onChange={e => {
						setFile(e.target.files?.[0] ?? null);
						setError(null);
					}}
				/>
				{error && <ActionError className="sw-modal__error">{error}</ActionError>}
			</Modal>

			<Modal
				open={open === 'reset'}
				title="Reset database?"
				danger
				confirmLabel="Erase everything"
				busy={busy}
				busyLabel="Resetting…"
				onConfirm={confirmReset}
				onCancel={closeModal}
			>
				<p>
					<strong>Erases drives, history, alerts and API tokens, and restores default settings.</strong> A backup is
					saved first.
				</p>
				<p data-note="restart">Afterwards, restart the SpinWatch app in TrueNAS so monitoring starts fresh.</p>
				{error && <ActionError className="sw-modal__error">{error}</ActionError>}
			</Modal>
		</>
	);
}
