import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useShallow } from 'zustand/shallow';
import type { ChangeMarker } from '@spinwatch/shared';
import { api } from '../api';
import { useStore, selectDrives } from '../store';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';
import { CloseButton } from '../components/ui/CloseButton';
import { Modal } from '../components/ui/Modal';
import { ChangeComparisonPanel } from '../components/changes/ChangeComparisonPanel';
import { ChangeMarkerForm } from '../components/changes/ChangeMarkerForm';
import { kindLabel, scopeLabel, sourceLabel } from '../components/changes/format';
import { ActionError, RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';

// Change markers (#428): what changed, when, and the before/after around each one.
const readMarkers = () => api.getChangeMarkers();

function MarkerList({
	markers,
	selectedId,
	driveName,
	onDelete,
}: {
	markers: ChangeMarker[];
	selectedId: number | null;
	driveName: (diskId: number) => string | undefined;
	onDelete?: (marker: ChangeMarker) => void;
}) {
	const { hour12 } = useTimeFormat();
	return (
		<ul className="sw-cmk-list">
			{markers.map(m => (
				<li key={m.id} className={`sw-cmk-item${m.id === selectedId ? ' is-selected' : ''}`}>
					<Link to={`/markers/${m.id}`} className="sw-cmk-link" aria-current={m.id === selectedId || undefined}>
						<span className="sw-cmk-label">{m.label}</span>
						<span className="sw-cmk-sub">
							{fmtDatetime(m.at, hour12)} · {scopeLabel(m.scope, driveName)}
							{kindLabel(m) && ` · ${kindLabel(m)}`}
						</span>
					</Link>
					<span className="sw-cmk-source">{sourceLabel(m)}</span>
					<span className="sw-cmk-delete">
						{m.source === 'operator' && onDelete && (
							<CloseButton aria-label={`Delete marker ${m.label}`} onClick={() => onDelete(m)} />
						)}
					</span>
				</li>
			))}
		</ul>
	);
}

export default function ChangeMarkers() {
	const { id } = useParams();
	const navigate = useNavigate();
	const drives = useStore(useShallow(selectDrives));
	const { data, error, retry, pending } = useRequest(readMarkers);
	const markers = data && [...data].reverse();
	const changeMarkers = markers?.filter(m => m.kind !== 'app_version_changed');
	const versionMarkers = markers?.filter(m => m.kind === 'app_version_changed');
	const selectedId = id ? Number(id) : null;
	const [deleteError, setDeleteError] = useState(false);

	const driveName = (diskId: number) => {
		const d = drives.find(x => x.id === diskId);
		return d ? (d.label ?? d.device) : undefined;
	};

	const [deleting, setDeleting] = useState<ChangeMarker | null>(null);
	const [removing, setRemoving] = useState(false);
	async function remove(m: ChangeMarker) {
		setRemoving(true);
		setDeleteError(false);
		try {
			await api.deleteChangeMarker(m.id);
			if (selectedId === m.id) navigate('/markers');
			retry();
		} catch {
			setDeleteError(true);
		} finally {
			setRemoving(false);
			setDeleting(null);
		}
	}

	return (
		<div className="sw-cmk">
			<p className="sw-sysnote">Sleep and wakes before and after each change.</p>

			<section className="sw-card">
				<header className="sw-card__head">
					<span className="eyebrow">Mark a change</span>
				</header>
				<div className="sw-card__body">
					<ChangeMarkerForm
						drives={drives}
						onCreated={m => {
							retry();
							navigate(`/markers/${m.id}`);
						}}
					/>
				</div>
			</section>

			<section className="sw-card" aria-labelledby="change-markers-heading">
				<header className="sw-card__head">
					<span className="eyebrow" id="change-markers-heading">
						Markers
					</span>
					{changeMarkers && <span className="sw-card__meta">{changeMarkers.length}</span>}
				</header>
				<div className="sw-card__body sw-card__body--flush">
					{deleteError && <ActionError>Could not delete the change marker.</ActionError>}
					{error && (
						<RequestError retry={retry} pending={pending} stale={!!markers}>
							Could not load change markers.
						</RequestError>
					)}
					{!markers && !error && <div className="sw-sysempty">Loading…</div>}
					{changeMarkers?.length === 0 && (
						<div className="sw-sysempty">
							No changes yet. SpinWatch records HDD Standby changes on its own; mark anything else above.
						</div>
					)}
					{changeMarkers && changeMarkers.length > 0 && (
						<MarkerList markers={changeMarkers} selectedId={selectedId} driveName={driveName} onDelete={setDeleting} />
					)}
				</div>
			</section>
			{versionMarkers && (
				<section className="sw-card" aria-labelledby="version-markers-heading">
					<header className="sw-card__head">
						<span className="eyebrow" id="version-markers-heading">
							App version changes
						</span>
						<span className="sw-card__meta">{versionMarkers.length}</span>
					</header>
					<div className="sw-card__body sw-card__body--flush">
						{versionMarkers.length > 0 ? (
							<MarkerList markers={versionMarkers} selectedId={selectedId} driveName={driveName} />
						) : (
							<div className="sw-sysempty">No version changes recorded yet.</div>
						)}
					</div>
				</section>
			)}
			{selectedId !== null && (
				<section className="sw-card sw-card--accent">
					<header className="sw-card__head">
						<span className="eyebrow">Before / after</span>
					</header>
					<div className="sw-card__body">
						<ChangeComparisonPanel markerId={selectedId} />
					</div>
				</section>
			)}
			<Modal
				open={deleting !== null}
				title="Delete this marker?"
				danger
				confirmLabel="Delete"
				busy={removing}
				onConfirm={() => deleting && !removing && void remove(deleting)}
				onCancel={() => !removing && setDeleting(null)}
			>
				<p>{deleting?.label}</p>
			</Modal>
		</div>
	);
}
