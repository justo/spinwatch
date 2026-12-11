import { useState } from 'react';
import { type ManagedPreview, type RemedyActionResult, type RemedyView, remedyTag } from '@spinwatch/shared';
import { api } from '../../api';
import { Modal } from '../ui/Modal';
import { DeleteWriteKey, PausedNote, ROOT_WARNING } from './WriteKeyControls';
import { ActionError } from '../ui/RequestError';

// The managed path (#430): SpinWatch makes the TrueNAS entries itself, after the
// operator has seen them exactly and confirmed.

// TrueNAS 27.0.0 refuses a privilege granting anything but its group roles (Full,
// Read-only, Sharing, Replication Admin), so System Cron Write alone cannot be given
// there; the probe accepts a Full Admin key instead (#488).
const onlyGroupRoles = (nas: string | null) => {
	const m = /(?:^|\D)(\d{2})\.\d/.exec(nas ?? '');
	return m !== null && Number(m[1]) >= 27;
};

function KeyStepsFullAdmin() {
	return (
		<>
			<p>
				TrueNAS 27 no longer grants System Cron Write on its own, so this key needs Full Admin. Give it a user of its
				own:
			</p>
			<ol className="sw-remedy__how-steps">
				<li>
					<strong>Credentials → Users → Add</strong>: name it, e.g. <code>spinwatch-cron</code>, and tick{' '}
					<strong>Disable Password</strong>. Turn on <strong>TrueNAS Access</strong> with the role{' '}
					<strong>Full Admin</strong>, and leave the other access toggles off.
				</li>
				<li>
					Select that user → <strong>Add API Key</strong>. Copy the key, which TrueNAS shows once, and paste it here
					with that username.
				</li>
			</ol>
		</>
	);
}

// Under the actions, whatever the fix's state. The steps for a key are offered
// only while one could be entered.
function Warnings({ remedy, howTo }: { remedy: RemedyView; howTo: boolean }) {
	const [open, setOpen] = useState(false);
	const close = () => setOpen(false);
	const fullAdmin = onlyGroupRoles(remedy.version.nas);
	return (
		<>
			<ul className="sw-remedy__list sw-remedy__warnings" data-section="warnings">
				<li data-warning="root">
					{ROOT_WARNING}
					{howTo && (
						<>
							{' '}
							<button type="button" className="sw-remedy__how" onClick={() => setOpen(true)}>
								How?
							</button>
						</>
					)}
				</li>
				{/* Always shown: status cannot reliably tell whether a tagged entry is left (#485). */}
				<li data-section="outlives">
					Stopping or uninstalling SpinWatch leaves this fix in place. Remove it first. If SpinWatch is unavailable,
					delete the “{remedyTag(remedy.id)}…” cron and init entries in TrueNAS System › Advanced Settings.
				</li>
			</ul>
			<Modal
				open={open}
				title={fullAdmin ? 'Create a Full Admin key' : 'Create a SYSTEM_CRON_WRITE key'}
				confirmLabel="Done"
				hideCancel
				onConfirm={close}
				onCancel={close}
			>
				{fullAdmin ? (
					<KeyStepsFullAdmin />
				) : (
					<>
						<p>A key carries its user's roles, so give it a user of its own:</p>
						<ol className="sw-remedy__how-steps">
							<li>
								<strong>Credentials → Users → Add</strong>: name it, e.g. <code>spinwatch-cron</code>, and tick{' '}
								<strong>Disable Password</strong>. Leave the access toggles off and the group as{' '}
								<strong>New group</strong>.
							</li>
							<li>
								<strong>Credentials → Privileges → Add</strong> (on 25.10,{' '}
								<strong>Credentials → Groups → Privileges</strong>
								): choose that group under <strong>Local Groups</strong>, add the role{' '}
								<strong>System Cron Write</strong>, and leave <strong>Web Shell Access</strong> off.
							</li>
							<li>
								Back in <strong>Credentials → Users</strong>, select that user → <strong>Add API Key</strong>. Copy the
								key, which TrueNAS shows once, and paste it here with that username.
							</li>
						</ol>
					</>
				)}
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
						A write key for <code>{key.username}</code> is stored.{' '}
						{key.paused_for !== undefined && <PausedNote address={key.paused_for} />}
					</span>
					<DeleteWriteKey onDeleted={onChanged} onError={setError} />
				</div>
			)}
			{(!key.configured || key.paused_for !== undefined) && (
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
						<span>API key ({onlyGroupRoles(remedy.version.nas) ? 'Full Admin' : 'SYSTEM_CRON_WRITE'})</span>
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
	const keyUsable = m.key.configured && m.key.paused_for === undefined;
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
					<p className="sw-remedy__text" data-section="managed-active">
						{remedy.status.state === 'applied_by_spinwatch'
							? 'SpinWatch is managing this fix.'
							: 'SpinWatch is managing this fix, but it is not fully in place.'}
					</p>
					{keyUsable ? (
						<>
							<div className="sw-remedy__actions">
								{remedy.status.state !== 'applied_by_spinwatch' && applyButton('Re-apply fix')}
								{removeButton}
								<DeleteWriteKey onDeleted={onChanged} onError={setError} />
							</div>
						</>
					) : (
						<>
							<p className="sw-remedy__text sw-remedy__text--dim">
								Removing it needs a write key, or delete the entries in TrueNAS yourself.
							</p>
							<WriteKey remedy={remedy} onChanged={onChanged} />
						</>
					)}
				</>
			) : (
				<>
					<WriteKey remedy={remedy} onChanged={onChanged} />
					<div className="sw-remedy__actions">
						{applyButton('Apply fix')}
						{removeButton}
					</div>
				</>
			)}
			{!m.available && m.reason && <p className="sw-remedy__text sw-remedy__text--dim">{m.reason}</p>}
			<Warnings remedy={remedy} howTo={!active || !keyUsable} />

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
