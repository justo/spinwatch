import { useState } from 'react';
import { type ManagedPreview, type RemedyActionResult, type RemedyView, remedyTag } from '@spinwatch/shared';
import { api } from '../../api';
import { Modal } from '../ui/Modal';
import { DeleteWriteKey, ROOT_WARNING } from './WriteKeyControls';
import { ActionError } from '../ui/RequestError';
import { CheckIcon, WarningIcon } from '../ui/StatusIcons';

// The managed path (#430): SpinWatch makes the TrueNAS entries itself, after the
// operator has seen them exactly and confirmed.

// Under the actions, whatever the fix's state. The steps for a key are offered
// only while one could be entered.
function Warnings({ remedy, howTo }: { remedy: RemedyView; howTo: boolean }) {
	const [open, setOpen] = useState(false);
	const close = () => setOpen(false);
	return (
		<>
			<ul className="sw-remedy__list sw-remedy__warnings" data-section="warnings">
				{(!remedy.managed.platform_key_writes || remedy.managed.key.configured) && (
					<li className="sw-remedy__iconline" data-warning="root">
						<span className="sw-remedy__icon sw-remedy__icon--warn">
							<WarningIcon />
						</span>
						<span>
							{ROOT_WARNING}
							{howTo && (
								<>
									{' '}
									<button type="button" className="sw-remedy__how" onClick={() => setOpen(true)}>
										How?
									</button>
								</>
							)}
						</span>
					</li>
				)}
				{/* Always shown: status cannot reliably tell whether a tagged entry is left (#485). */}
				<li className="sw-remedy__iconline" data-section="outlives">
					<span className="sw-remedy__icon sw-remedy__icon--warn">
						<WarningIcon />
					</span>
					<span>
						Stopping or uninstalling SpinWatch leaves this fix in place. Remove it first. If SpinWatch is unavailable,
						delete the “{remedyTag(remedy.id)}…” cron and init entries in TrueNAS System › Advanced Settings.
					</span>
				</li>
			</ul>
			<Modal
				open={open}
				title="Create a Full Admin key"
				confirmLabel="Done"
				hideCancel
				onConfirm={close}
				onCancel={close}
			>
				<p>Use any Full Admin account, such as your own. SpinWatch uses this key only to apply or remove fixes.</p>
				<ol className="sw-remedy__how-steps">
					<li>
						Profile menu → <strong>My API Keys</strong> → <strong>Add</strong>. Paste the key here with that account’s
						username.
					</li>
				</ol>
			</Modal>
		</>
	);
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function WriteKey({ remedy, onChanged }: { remedy: RemedyView; onChanged: () => void }) {
	const key = remedy.managed.key;
	const [username, setUsername] = useState('');
	const [apiKey, setApiKey] = useState('');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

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

	return (
		<div className="sw-remedy__key" data-section="write-key">
			{key.configured && (
				<div className="sw-remedy__key-row">
					<span className="sw-remedy__text">
						A write key for <code>{key.username}</code> is stored.
						{remedy.managed.platform_key_writes && ' Not needed while the connection key is Full Admin.'}
					</span>
					<DeleteWriteKey onDeleted={onChanged} onError={setError} />
				</div>
			)}
			{!key.configured && (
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
						<span>API key (Full Admin)</span>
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
			{error && <ActionError className="sw-remedy__text sw-remedy__text--warn">{error}</ActionError>}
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
			setResult(await run());
			onChanged();
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
			setStage('idle');
		}
	};

	const active = m.recorded !== null;
	const keyUsable = m.platform_key_writes || m.key.configured;
	const applyButton = (label: string) => (
		<button
			type="button"
			className="sw-btn sw-btn--secondary"
			disabled={!m.available || busy}
			onClick={() => void showPreview()}
		>
			{label}
		</button>
	);
	const removeButton = m.can_undo && (
		<button
			type="button"
			className="sw-btn sw-btn--secondary"
			disabled={busy}
			onClick={() => {
				setResult(null);
				setStage('undo');
			}}
		>
			Remove fix
		</button>
	);

	return (
		<div className="sw-remedy__managed">
			{active ? (
				<>
					{remedy.status.state === 'applied_by_spinwatch' ? (
						<p className="sw-remedy__text sw-remedy__iconline" data-section="managed-active">
							{/* Same condition as the badge's check, so the card never shows a check beside "Awaiting hourly run". */}
							{remedy.status.in_effect !== false && remedy.status.confirmed && (
								<span className="sw-remedy__icon sw-remedy__icon--ok">
									<CheckIcon />
								</span>
							)}
							<span>SpinWatch is managing this fix.</span>
						</p>
					) : (
						<p className="sw-remedy__text" data-section="managed-active">
							SpinWatch is managing this fix, but it is not fully in place.
						</p>
					)}
					{keyUsable ? (
						<>
							<div className="sw-remedy__actions">
								{remedy.status.state !== 'applied_by_spinwatch' && applyButton('Re-apply fix')}
								{removeButton}
								{m.key.configured && !m.platform_key_writes && (
									<DeleteWriteKey onDeleted={onChanged} onError={setError} />
								)}
							</div>
							{m.key.configured && m.platform_key_writes && <WriteKey remedy={remedy} onChanged={onChanged} />}
						</>
					) : (
						<>
							<p className="sw-remedy__text sw-remedy__text--dim">
								Removing it needs a Full Admin key, or delete the entries in TrueNAS yourself.
							</p>
							<WriteKey remedy={remedy} onChanged={onChanged} />
						</>
					)}
				</>
			) : (
				<>
					{(!m.platform_key_writes || m.key.configured) && <WriteKey remedy={remedy} onChanged={onChanged} />}
					<div className="sw-remedy__actions">
						{applyButton('Apply fix')}
						{removeButton}
					</div>
				</>
			)}
			{!m.available && m.reason && <p className="sw-remedy__text sw-remedy__text--dim">{m.reason}</p>}
			<Warnings remedy={remedy} howTo={!m.key.configured} />

			<Modal
				open={stage === 'preview' && preview !== null}
				title="Apply the fix?"
				className="sw-modal--wide"
				confirmLabel="Apply fix"
				busy={busy}
				busyLabel="Applying…"
				onConfirm={() => preview && void act(() => api.applyRemedy(remedy.id, preview.fingerprint))}
				onCancel={() => setStage('idle')}
			>
				<div className="sw-remedy__stage">
					<p className="sw-remedy__text">SpinWatch will create these entries, then run the cron job once.</p>
					{preview && <PlanEntries preview={preview} />}
					<p className="sw-remedy__text sw-remedy__text--warn" role="note" data-section="outlives-warning">
						Stopping or uninstalling SpinWatch leaves this fix in place. Remove it here first.
					</p>
				</div>
			</Modal>
			<Modal
				open={stage === 'undo'}
				title="Remove the fix?"
				confirmLabel="Remove fix"
				busy={busy}
				busyLabel="Removing…"
				onConfirm={() => void act(() => api.undoRemedy(remedy.id))}
				onCancel={() => setStage('idle')}
			>
				<p className="sw-remedy__text">
					Deletes only the entries SpinWatch created. Temperatures return after a reboot.
				</p>
			</Modal>

			{result && <Outcome result={result} />}
			{error && <ActionError className="sw-remedy__text sw-remedy__text--warn">{error}</ActionError>}
		</div>
	);
}
