import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
	APM_VALUES,
	DRIVE_SETTINGS_FIELDS,
	type DriveSettings,
	type DriveSettingsChange,
	type DriveSettingsField,
	type DriveSettingsList,
	type DriveSettingsResult,
	type DriveSettingsValues,
	HDD_STANDBY_VALUES,
	MAX_DRIVE_DESCRIPTION,
} from '@spinwatch/shared';
import { api } from '../../api';
import { useRequest } from '../../hooks/useRequest';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { ActionError, RequestError } from '../ui/RequestError';
import { powerPath } from './range';

// `expected` is the value on screen when the field was first edited, so a reload in between cannot hide a conflict.
type Drafts = Record<string, Omit<DriveSettingsChange, 'identifier'>>;
type Status = { ok: boolean; text: string };

const CONFLICT = 'its settings changed in TrueNAS meanwhile. The table now shows those.';

const standbyText = (v: string) => (v === 'ALWAYS ON' ? 'Always On' : /^\d+$/.test(v) ? `${v} min` : v || '—');
const apmText = (v: string) => (v === 'DISABLED' ? 'Disabled' : v || '—');
const sizeText = (bytes: number | null) => (bytes ? `${(bytes / 2 ** 40).toFixed(2)} TiB` : '—');

const SELECTS = [
	{ field: 'hdd_standby', label: 'HDD Standby', values: HDD_STANDBY_VALUES, text: standbyText },
	{ field: 'adv_power_mgmt', label: 'APM', values: APM_VALUES, text: apmText },
] as const;

const byPool = (a: DriveSettings, b: DriveSettings) =>
	Number(a.pool === null) - Number(b.pool === null) ||
	(a.pool ?? '').localeCompare(b.pool ?? '') ||
	a.name.localeCompare(b.name, undefined, { numeric: true });

function statusOf(res: DriveSettingsResult): Status {
	if (res.ok) return { ok: true, text: 'Saved in TrueNAS.' };
	if (res.code === 'partial') return { ok: false, text: `${res.message}. The rest are marked above.` };
	if (res.code === 'unconfirmed') return { ok: false, text: res.message };
	if (res.disks.length > 0) return { ok: false, text: 'Nothing was saved. The reasons are marked above.' };
	return { ok: false, text: `Not saved: ${res.message}` };
}

/** What TrueNAS has saved for each drive, editable in place where it can be written. */
export function DriveSettingsTable() {
	const request = useRequest(api.getDriveSettings);
	const [drafts, setDrafts] = useState<Drafts>({});
	// Laid over the list it was saved from until a newer one is read.
	const [saved, setSaved] = useState<{
		list?: DriveSettingsList;
		values: Record<string, Partial<DriveSettingsValues>>;
	}>({ values: {} });
	const [problems, setProblems] = useState<Record<string, string>>({});
	const [status, setStatus] = useState<Status | null>(null);
	const [saving, setSaving] = useState(false);

	const list = request.data;
	const justSaved = saved.list === list ? saved.values : {};
	const drives = (list?.drives ?? []).map(d => ({ ...d, ...justSaved[d.identifier] })).sort(byPool);
	const locked = list?.locked ?? null;
	const value = (d: DriveSettings, f: DriveSettingsField) => drafts[d.identifier]?.set[f] ?? d[f];
	const edited = (d: DriveSettings, f: DriveSettingsField) => value(d, f) !== d[f];

	const changes = drives.flatMap((d): DriveSettingsChange[] => {
		const fields = DRIVE_SETTINGS_FIELDS.filter(f => edited(d, f));
		if (fields.length === 0) return [];
		const draft = drafts[d.identifier]!;
		const pick = (from: Partial<DriveSettingsValues>) => Object.fromEntries(fields.map(f => [f, from[f]]));
		return [{ identifier: d.identifier, expected: pick(draft.expected), set: pick(draft.set) }];
	});
	const unsaved = changes.length > 0;
	const sendsToDrive = changes.some(c => c.set.hdd_standby !== undefined || c.set.adv_power_mgmt !== undefined);

	useEffect(() => {
		if (!unsaved) return;
		const warn = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [unsaved]);

	const edit = (d: DriveSettings, field: DriveSettingsField, next: string) => {
		setStatus(null);
		setDrafts(all => {
			const draft = all[d.identifier];
			return {
				...all,
				[d.identifier]: {
					expected: { [field]: d[field], ...draft?.expected },
					set: { ...draft?.set, [field]: next },
				},
			};
		});
	};
	const cancel = () => {
		setDrafts({});
		setProblems({});
		setStatus(null);
	};
	const save = async () => {
		setSaving(true);
		setStatus(null);
		setProblems({});
		try {
			const res = await api.saveDriveSettings(changes);
			const codes = new Map(res.disks.map(d => [d.identifier, d.code]));
			const wasSaved = (c: DriveSettingsChange) => res.ok || codes.get(c.identifier) === 'ok';
			setSaved({
				list,
				values: {
					...justSaved,
					...Object.fromEntries(
						changes.filter(wasSaved).map(c => [c.identifier, { ...justSaved[c.identifier], ...c.set }]),
					),
				},
			});
			// A conflict drops its edit too, to show what TrueNAS has now.
			const kept = changes.filter(c => !wasSaved(c) && codes.get(c.identifier) !== 'conflict');
			setDrafts(Object.fromEntries(kept.map(c => [c.identifier, { expected: c.expected, set: c.set }])));
			setProblems(
				Object.fromEntries(
					res.disks.filter(d => d.code !== 'ok').map(d => [d.identifier, d.code === 'conflict' ? CONFLICT : d.message]),
				),
			);
			setStatus(statusOf(res));
		} catch (e) {
			setStatus({ ok: false, text: e instanceof Error ? e.message : String(e) });
		} finally {
			setSaving(false);
			request.retry();
		}
	};

	if (!list) {
		if (!request.error) return <div className="loading">Loading drive settings…</div>;
		return (
			<RequestError retry={request.retry} pending={request.pending}>
				{request.error}
			</RequestError>
		);
	}
	if (drives.length === 0) return null;

	return (
		<Card title="Drive settings" meta="Saved in TrueNAS" flush>
			{request.error && (
				<RequestError retry={request.retry} pending={request.pending} stale>
					{request.error}
				</RequestError>
			)}
			<div className="sw-table-wrap">
				<table className="sw-table sw-table--stack sw-drvset" aria-label="Drive settings">
					<thead>
						<tr>
							<th>Drive</th>
							<th>Pool</th>
							<th>HDD Standby</th>
							<th>APM</th>
							<th>Description</th>
							<th>Model</th>
							<th>Serial</th>
							<th className="sw-table__num">Size</th>
							<th className="sw-table__num">RPM</th>
							<th>Transfer mode</th>
						</tr>
					</thead>
					<tbody>
						{drives.map(d => (
							<Fragment key={d.identifier}>
								<tr>
									<td data-label="Drive">
										<Link to={powerPath(d.disk_id)}>{d.name}</Link>
									</td>
									<td data-label="Pool">{d.pool ?? '—'}</td>
									{SELECTS.map(({ field, label, values, text }) => {
										const current = value(d, field);
										return (
											<td key={field} data-label={label}>
												{locked ? (
													text(d[field])
												) : (
													<select
														className={`sw-input${edited(d, field) ? ' is-unsaved' : ''}`}
														aria-label={`${label}, ${d.name}`}
														value={current}
														disabled={saving}
														onChange={e => edit(d, field, e.target.value)}
													>
														{!values.includes(d[field]) && <option value={d[field]}>{text(d[field])}</option>}
														{values.map(v => (
															<option key={v} value={v}>
																{text(v)}
															</option>
														))}
													</select>
												)}
											</td>
										);
									})}
									<td data-label="Description">
										{locked ? (
											d.description || '—'
										) : (
											<input
												className={`sw-input sw-drvset__desc${edited(d, 'description') ? ' is-unsaved' : ''}`}
												aria-label={`Description, ${d.name}`}
												maxLength={MAX_DRIVE_DESCRIPTION}
												value={value(d, 'description')}
												disabled={saving}
												onChange={e => edit(d, 'description', e.target.value)}
											/>
										)}
									</td>
									<td data-label="Model">{d.model || '—'}</td>
									<td data-label="Serial">{d.serial || '—'}</td>
									<td data-label="Size" className="sw-table__num">
										{sizeText(d.size)}
									</td>
									<td data-label="RPM" className="sw-table__num">
										{d.rotation_rate ?? '—'}
									</td>
									<td data-label="Transfer mode">{d.transfer_mode || '—'}</td>
								</tr>
								{problems[d.identifier] && (
									<tr>
										<td colSpan={10} className="sw-drvset__problem">
											{d.name} was not saved: {problems[d.identifier]}
										</td>
									</tr>
								)}
							</Fragment>
						))}
					</tbody>
				</table>
			</div>
			<footer className="sw-drvset__foot">
				{locked ? (
					<p>
						{locked.reason}{' '}
						<Link to={locked.path}>{locked.path === '/settings' ? 'Open Settings' : 'Open System Patches'}</Link>
					</p>
				) : (
					<>
						{sendsToDrive && (
							<p>
								TrueNAS sends both HDD Standby and APM to a changed drive, which can wake it. It does not report whether
								the drive accepted them.
							</p>
						)}
						<div className="sw-set-actions">
							<Button type="button" variant="primary" onClick={() => void save()} disabled={!unsaved || saving}>
								{saving ? 'Saving…' : 'Save'}
							</Button>
							<Button type="button" variant="ghost" onClick={cancel} disabled={!unsaved || saving}>
								Cancel
							</Button>
							<p className="sw-drvset__warn">
								Save changes these settings in TrueNAS itself. They apply system-wide and stay in effect even if
								SpinWatch is stopped or removed.
							</p>
							{status &&
								(status.ok ? (
									<span className="sw-set-status sw-set-status--ok" role="status">
										{status.text}
									</span>
								) : (
									<ActionError>{status.text}</ActionError>
								))}
						</div>
					</>
				)}
			</footer>
		</Card>
	);
}
