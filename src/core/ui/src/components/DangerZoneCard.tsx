import { useRef, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../hooks/useAuth';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { Modal } from './ui/Modal';

type Operation = 'export' | 'import' | 'reset';

// Settings card for the whole-database operations: export a backup, restore
// one, and reset to a fresh install. Each opens a confirmation modal before
// anything happens — none of the three buttons acts on its own click.
//
// Import and reset end with a full page reload rather than a store refresh.
// They replace every table at once, so the drive list, the timeline, the alert
// feed and the SSE stream are all stale simultaneously; reloading is both
// simpler and more honest than re-fetching each one and hoping nothing was
// missed.
export function DangerZoneCard() {
	const { status } = useAuth();
	const [open, setOpen] = useState<Operation | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [file, setFile] = useState<File | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);

	// The server refuses all three operations unless credentials are configured
	// (see server/src/routes/api/maintenance.ts). Saying so up front beats
	// letting the operator discover it from a 403 inside the modal.
	const locked = status !== null && !status.enabled;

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
			const blob = await api.exportDatabase();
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

	function confirmImport() {
		if (!file) return;
		return run(async () => {
			await api.importDatabase(file);
			window.location.reload();
			return null;
		});
	}

	function confirmReset() {
		return run(async () => {
			await api.resetDatabase();
			window.location.reload();
			return null;
		});
	}

	return (
		// The wrapper carries the alert edge, so the shared Card stays generic.
		<div className="sw-danger-zone">
			<Card title="Danger Zone">
				<p className="sw-danger-intro">
					Whole-database operations. Each one asks for confirmation first, and the two destructive ones save an
					automatic backup on the server before they run.
				</p>

				{locked && (
					<div className="sw-danger-locked">
						These operations are disabled because this server has no credentials configured. Set{' '}
						<code>AUTH_USERNAME</code> and <code>AUTH_PASSWORD</code> and restart — an open port must not hand out or
						destroy the database.
					</div>
				)}

				<div className="sw-danger-row">
					<div>
						<div className="sw-set-label">Export database</div>
						<div className="sw-set-help">
							Download a complete snapshot — drives, history, settings and API keys. Treat the file as a credential: it
							contains everything the server knows.
						</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" onClick={() => openModal('export')} disabled={locked}>
							Export
						</Button>
					</div>
				</div>

				<div className="sw-danger-row">
					<div>
						<div className="sw-set-label">Import database</div>
						<div className="sw-set-help">
							Replace everything with a previously exported snapshot. A backup taken on an older version is migrated
							forward automatically.
						</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" onClick={() => openModal('import')} disabled={locked}>
							Import
						</Button>
					</div>
				</div>

				<div className="sw-danger-row sw-danger-row--last">
					<div>
						<div className="sw-set-label">Reset database</div>
						<div className="sw-set-help">
							Erase all drives, history, alerts and API keys, and restore default settings. The drives themselves are
							not touched — only what SpinWatch has recorded about them.
						</div>
					</div>
					<div className="sw-set-control">
						<Button variant="secondary" className="sw-btn--danger" onClick={() => openModal('reset')} disabled={locked}>
							Reset
						</Button>
					</div>
				</div>

				{note && <div className="sw-danger-note">{note}</div>}
			</Card>

			<Modal
				open={open === 'export'}
				title="Export database?"
				confirmLabel="Export"
				busy={busy}
				busyLabel="Preparing…"
				onConfirm={confirmExport}
				onCancel={closeModal}
			>
				<p>
					This downloads a complete copy of the SpinWatch database, including API key hashes and the session-signing
					secret.
				</p>
				<p>Anyone who has the file can read everything this server has recorded. Store it somewhere you trust.</p>
				{error && <div className="sw-modal__error">{error}</div>}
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
					<strong>This replaces every record in the database.</strong> Drives, history, alerts, settings and API keys
					are all overwritten by the contents of the file you choose.
				</p>
				<p>
					A backup of the current database is saved on the server first. Your login stays valid — the session-signing
					secret is never taken from an imported file.
				</p>
				<input
					ref={fileInput}
					className="sw-input sw-danger-file"
					type="file"
					accept=".db,.sqlite,.sqlite3,application/vnd.sqlite3,application/octet-stream"
					onChange={e => {
						setFile(e.target.files?.[0] ?? null);
						setError(null);
					}}
				/>
				{error && <div className="sw-modal__error">{error}</div>}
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
					<strong>This erases every record SpinWatch has collected</strong> — drives, power-state history, wake events,
					alerts and API keys — and restores the default settings.
				</p>
				<p>
					A backup of the current database is saved on the server first, and your login stays valid. Export a copy now
					if you want one you can keep.
				</p>
				{error && <div className="sw-modal__error">{error}</div>}
			</Modal>
		</div>
	);
}
