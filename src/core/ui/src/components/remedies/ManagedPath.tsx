import { useState } from 'react';
import type { ManagedPreview, RemedyActionResult, RemedyView } from '@spinwatch/shared';
import { api } from '../../api';

// The managed path (#430): SpinWatch makes the TrueNAS entries itself, after the
// operator has seen them exactly and typed a confirmation.

export const ROOT_WARNING =
	'A key with the SYSTEM_CRON_WRITE role can create and run any command as root on your NAS. ' +
	'SpinWatch stores it, lends it to the probe only for a change you confirm here, and uses it for nothing else. ' +
	'Delete it when you no longer want SpinWatch to make changes.';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function RootWarning() {
	return (
		<p className="sw-remedy__text sw-remedy__text--warn" role="note" data-warning="root">
			{ROOT_WARNING}
		</p>
	);
}

function WriteKey({ remedy, onChanged }: { remedy: RemedyView; onChanged: () => void }) {
	const key = remedy.managed.key;
	const [username, setUsername] = useState('');
	const [apiKey, setApiKey] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);

	const save = async () => {
		setBusy(true);
		setError(null);
		try {
			await api.saveRemedyWriteKey(username, apiKey);
			setApiKey('');
			onChanged();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	const remove = async () => {
		setBusy(true);
		setError(null);
		try {
			await api.deleteRemedyWriteKey();
			setConfirmDelete(false);
			onChanged();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="sw-remedy__key" data-section="write-key">
			<RootWarning />
			{key.configured ? (
				<div className="sw-remedy__key-row">
					<span className="sw-remedy__text">
						A write key for <code>{key.username}</code> is stored.
					</span>
					{confirmDelete ? (
						<>
							<button type="button" className="sw-btn sw-btn--danger" onClick={remove} disabled={busy}>
								Delete it now
							</button>
							<button type="button" className="sw-btn sw-btn--ghost" onClick={() => setConfirmDelete(false)}>
								Keep it
							</button>
						</>
					) : (
						<button type="button" className="sw-btn sw-btn--secondary" onClick={() => setConfirmDelete(true)}>
							Delete key
						</button>
					)}
				</div>
			) : (
				<form
					className="sw-remedy__key-form"
					onSubmit={e => {
						e.preventDefault();
						void save();
					}}
				>
					<label>
						<span>TrueNAS user</span>
						<input
							className="sw-input sw-platform-input"
							value={username}
							onChange={e => setUsername(e.target.value)}
							autoComplete="off"
							required
						/>
					</label>
					<label>
						<span>API key (SYSTEM_CRON_WRITE)</span>
						<input
							className="sw-input sw-platform-input"
							type="password"
							value={apiKey}
							onChange={e => setApiKey(e.target.value)}
							autoComplete="off"
							required
						/>
					</label>
					<button type="submit" className="sw-btn sw-btn--secondary" disabled={busy || !username || !apiKey}>
						{busy ? 'Checking…' : 'Check and save'}
					</button>
				</form>
			)}
			{error && (
				<p className="sw-remedy__text sw-remedy__text--warn" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

function PlanEntries({ preview }: { preview: ManagedPreview }) {
	const { plan } = preview;
	return (
		<div className="sw-remedy__entries-wrap">
			<table className="sw-remedy__entries" data-section="preview">
				<thead>
					<tr>
						<th scope="col">TrueNAS entry</th>
						<th scope="col">When</th>
						<th scope="col">Command</th>
						<th scope="col">Description</th>
					</tr>
				</thead>
				<tbody>
					{plan.init_scripts.map(e => (
						<tr key={`init:${e.comment}`}>
							<td>Init/Shutdown script</td>
							<td>
								{e.when}, timeout {e.timeout}s
							</td>
							<td>
								<code>{e.command}</code>
							</td>
							<td>{e.comment}</td>
						</tr>
					))}
					{plan.cron_jobs.map(e => {
						const s = e.schedule;
						return (
							<tr key={`cron:${e.description}`}>
								<td>Cron job ({e.user}, output hidden)</td>
								<td>
									<code>{`${s.minute} ${s.hour} ${s.dom} ${s.month} ${s.dow}`}</code>
								</td>
								<td>
									<code>{e.command}</code>
								</td>
								<td>{e.description}</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}

function Outcome({ result }: { result: RemedyActionResult }) {
	return (
		<div className="sw-remedy__outcome" role="status" data-outcome={result.code}>
			<p className={`sw-remedy__text${result.ok ? '' : ' sw-remedy__text--warn'}`}>{result.message}</p>
			{result.refused.length > 0 && (
				<ul className="sw-remedy__text--dim">
					{result.refused.map(r => (
						<li key={`${r.kind}:${r.id}`}>
							{r.kind === 'cron_job' ? 'Cron job' : 'Init/Shutdown script'} {r.id}: {r.reason}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

// Typed confirmation: the button stays off until the word is typed exactly.
function Confirm({
	word,
	label,
	busy,
	onConfirm,
}: {
	word: string;
	label: string;
	busy: boolean;
	onConfirm: () => void;
}) {
	const [typed, setTyped] = useState('');
	return (
		<div className="sw-remedy__confirm">
			<label>
				<span>
					Type <strong>{word}</strong> to confirm
				</span>
				<input
					className="sw-input sw-platform-input"
					value={typed}
					onChange={e => setTyped(e.target.value)}
					autoComplete="off"
					aria-label={`Type ${word} to confirm`}
				/>
			</label>
			<button type="button" className="sw-btn sw-btn--primary" disabled={busy || typed !== word} onClick={onConfirm}>
				{busy ? 'Working…' : label}
			</button>
		</div>
	);
}

export function ManagedPath({ remedy, onChanged }: { remedy: RemedyView; onChanged: () => void }) {
	const m = remedy.managed;
	const [preview, setPreview] = useState<ManagedPreview | null>(null);
	const [stage, setStage] = useState<'idle' | 'preview' | 'undo'>('idle');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<RemedyActionResult | null>(null);

	const showPreview = async () => {
		setError(null);
		setResult(null);
		try {
			setPreview(await api.getRemedyPreview(remedy.id));
			setStage('preview');
		} catch (e) {
			setError(errorText(e));
		}
	};
	const act = async (run: () => Promise<RemedyActionResult>) => {
		setBusy(true);
		setError(null);
		try {
			const res = await run();
			setResult(res);
			setStage('idle');
			onChanged();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="sw-remedy__path" data-path="managed">
			<h3 className="sw-remedy__path-title">Let SpinWatch manage it</h3>
			<WriteKey remedy={remedy} onChanged={onChanged} />

			{m.recorded && (
				<p className="sw-remedy__text">
					SpinWatch created {m.recorded.init_ids.length + m.recorded.cron_ids.length} TrueNAS entries for this.
					{!m.key.configured && ' Undo needs a write key: enter one above, or delete the entries in TrueNAS yourself.'}
				</p>
			)}

			<div className="sw-remedy__actions">
				<button
					type="button"
					className="sw-btn sw-btn--secondary"
					disabled={!m.available || busy}
					onClick={() => void showPreview()}
				>
					Preview the change
				</button>
				{m.can_undo && (
					<button
						type="button"
						className="sw-btn sw-btn--secondary"
						disabled={busy}
						onClick={() => {
							setResult(null);
							setStage('undo');
						}}
					>
						Undo
					</button>
				)}
			</div>
			{!m.available && m.reason && <p className="sw-remedy__text sw-remedy__text--dim">{m.reason}</p>}

			{stage === 'preview' && preview && (
				<div className="sw-remedy__stage">
					<p className="sw-remedy__text">
						SpinWatch will create exactly these entries in TrueNAS, then run the first cron job once so the fix takes
						effect now. Entries it already made are kept; anything else tagged as this fix stops the change.
					</p>
					<PlanEntries preview={preview} />
					<Confirm
						word="apply"
						label="Apply"
						busy={busy}
						onConfirm={() => void act(() => api.applyRemedy(remedy.id, preview.fingerprint))}
					/>
				</div>
			)}
			{stage === 'undo' && (
				<div className="sw-remedy__stage">
					<p className="sw-remedy__text">
						SpinWatch will delete only the entries it created and recorded. Temperatures come back after{' '}
						<code>sudo modprobe drivetemp</code> or a reboot, and the SMART alert block lapses by itself within about 67
						minutes.
					</p>
					<Confirm word="undo" label="Undo" busy={busy} onConfirm={() => void act(() => api.undoRemedy(remedy.id))} />
				</div>
			)}

			{result && <Outcome result={result} />}
			{error && (
				<p className="sw-remedy__text sw-remedy__text--warn" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}
