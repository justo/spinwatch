import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useShallow } from 'zustand/shallow';
import type { ChangeMarker } from '@spinwatch/shared';
import { api } from '../api';
import { useStore, selectDrives } from '../store';
import { fmtDatetime, useTimeFormat } from '../hooks/useTimeFormat';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { ChangeComparisonPanel } from '../components/changes/ChangeComparisonPanel';
import { ChangeMarkerForm } from '../components/changes/ChangeMarkerForm';
import { kindLabel, scopeLabel, sourceLabel } from '../components/changes/format';

// Change markers (#428): what changed, when, and the before/after around each one.
export default function ChangeMarkers() {
	const { id } = useParams();
	const navigate = useNavigate();
	const { hour12 } = useTimeFormat();
	const drives = useStore(useShallow(selectDrives));
	const [markers, setMarkers] = useState<ChangeMarker[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const selectedId = id ? Number(id) : null;

	const load = useCallback(() => {
		api
			.getChangeMarkers()
			.then(ms => {
				setMarkers([...ms].reverse());
				setError(null);
			})
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(load, [load]);

	const driveName = (diskId: number) => {
		const d = drives.find(x => x.id === diskId);
		return d ? (d.label ?? d.device) : undefined;
	};

	async function remove(m: ChangeMarker) {
		try {
			await api.deleteChangeMarker(m.id);
			if (selectedId === m.id) navigate('/markers');
			load();
		} catch (e) {
			setError((e as Error).message);
		}
	}

	return (
		<div className="sw-cmk">
			<p className="sw-sysnote">
				Changes SpinWatch detected, and ones you mark yourself, with how sleep and wakes compared before and after each.
			</p>

			<section className="sw-card">
				<header className="sw-card__head">
					<span className="eyebrow">Mark a change</span>
				</header>
				<div className="sw-card__body">
					<ChangeMarkerForm
						drives={drives}
						onCreated={m => {
							load();
							navigate(`/markers/${m.id}`);
						}}
					/>
				</div>
			</section>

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

			<section className="sw-card">
				<header className="sw-card__head">
					<span className="eyebrow">Markers</span>
					{markers && <span className="sw-card__meta">{markers.length}</span>}
				</header>
				<div className="sw-card__body sw-card__body--flush">
					{error && <div className="sw-sysempty">Could not load: {error}</div>}
					{!markers && !error && <div className="sw-sysempty">Loading…</div>}
					{markers?.length === 0 && (
						<div className="sw-sysempty">
							No changes yet. SpinWatch records HDD Standby changes on its own; mark anything else above.
						</div>
					)}
					{markers && markers.length > 0 && (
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
									<span className="sw-cmk-side">
										<Badge tone={m.source === 'operator' ? 'info' : 'neutral'}>{sourceLabel(m)}</Badge>
										{m.source === 'operator' && (
											<Button variant="ghost" onClick={() => remove(m)} aria-label={`Delete marker ${m.label}`}>
												Delete
											</Button>
										)}
									</span>
								</li>
							))}
						</ul>
					)}
				</div>
			</section>
		</div>
	);
}
