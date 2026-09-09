import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api, type IdentityDetail, type IdentityInstance } from '../api';
import { Card } from '../components/ui/Card';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Facts, LifetimeActivity, Provenance, Recognition } from '../components/identity/sections';
import { InstanceStrip } from '../components/identity/InstanceStrip';
import { fmtDur } from '../components/timeline/lib/format';

// Everything SpinWatch has collected about one process. The panel answers "what
// was that bar"; this answers "what is this thing", which is a different
// question and worth a URL of its own.

function Instances({ instances, hour12 }: { instances: IdentityInstance[]; hour12: boolean }) {
	if (instances.length === 0) {
		return (
			<p className="sw-detail-prose sw-detail-empty">
				No instances recorded. Wakes attributed to this process are counted above; continuous attribution has to be on
				for individual runs to be recorded.
			</p>
		);
	}
	return (
		<div className="sw-table-wrap">
			<table className="sw-table sw-table--stack">
				<thead>
					<tr>
						<th>Started</th>
						<th>Duration</th>
						<th>Active</th>
						<th>Reads</th>
						<th>Writes</th>
						<th>Pool</th>
						<th>Dataset</th>
					</tr>
				</thead>
				<tbody>
					{instances.map(i => (
						<tr key={i.id}>
							<td className="sw-mono" data-label="Started">
								{fmtDatetime(i.startedAt, hour12)}
								{i.wokeDisk && (
									<span className="sw-woke-tag" title="This instance spun the pool up">
										WOKE
									</span>
								)}
							</td>
							<td className="sw-mono" data-label="Duration">
								{i.endedAt === null ? (
									<span style={{ color: 'var(--ok)' }}>running</span>
								) : (
									fmtDur((i.endedAt - i.startedAt) * 1000)
								)}
							</td>
							<td className="sw-mono" data-label="Active">
								{fmtDur(i.activeSeconds * 1000)}
							</td>
							<td className="sw-mono" data-label="Reads">
								{i.readCount.toLocaleString()}
							</td>
							<td className="sw-mono" data-label="Writes">
								{i.writeCount.toLocaleString()}
							</td>
							<td className="sw-mono" data-label="Pool">
								<span className="sw-pool-tag">{i.pool || '—'}</span>
							</td>
							<td className="sw-mono" data-label="Dataset">
								{i.dataset ?? '—'}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export default function ProcessDetail() {
	const { id } = useParams();
	const [params] = useSearchParams();
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<IdentityDetail | null>(null);
	const [instances, setInstances] = useState<IdentityInstance[]>([]);
	const [failed, setFailed] = useState(false);

	// A Wake Causes row groups by process *name*, which several processes can
	// share; it passes the count so this page can say which one it is showing
	// rather than presenting one command line as though it described the group.
	const siblings = Number.parseInt(params.get('siblings') ?? '', 10);

	useEffect(() => {
		const n = Number.parseInt(id ?? '', 10);
		if (!Number.isFinite(n)) {
			setFailed(true);
			return;
		}
		let live = true;
		setDetail(null);
		setInstances([]);
		setFailed(false);
		api.getIdentity(n).then(
			d => live && setDetail(d),
			() => live && setFailed(true),
		);
		// Its own request: the instance list is the one part that grows without
		// bound, and the header should not wait on it.
		api.getIdentityInstances(n).then(
			rows => live && setInstances(rows),
			() => {},
		);
		return () => {
			live = false;
		};
	}, [id]);

	if (failed) {
		return (
			<div>
				<div className="page-header">
					<span className="page-title">Process</span>
				</div>
				<div className="page-content">
					<p className="sw-detail-prose sw-detail-empty">Could not load this process.</p>
				</div>
			</div>
		);
	}

	if (detail === null) {
		return (
			<div>
				<div className="page-header">
					<span className="page-title">Process</span>
				</div>
				<div className="page-content">
					<div className="loading">Loading…</div>
				</div>
			</div>
		);
	}

	const i = detail.identity;
	const comm = i.raw_process && i.raw_process !== i.process ? i.raw_process : null;

	return (
		<div>
			<div className="page-header">
				<span className="page-title page-title--name sw-mono">{i.process || i.raw_process || 'Process'}</span>
				<span className="header-meta">
					{comm && <span className="sw-mono">{comm} · </span>}
					{detail.activity.sessions.toLocaleString()} instance{detail.activity.sessions === 1 ? '' : 's'}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</span>
			</div>

			<div className="page-content sw-proc-page">
				{siblings > 1 && (
					<div className="sw-detail-note" data-testid="identity-sibling-note">
						Showing the busiest of <b>{siblings}</b> processes running under this name.
					</div>
				)}

				<Card title="RECOGNITION">
					<Recognition detail={detail} heading={null} />
				</Card>

				<Card title="ACTIVITY" meta="all retained history">
					<LifetimeActivity detail={detail} hour12={hour12} heading={null} />
					<InstanceStrip instances={instances} hour12={hour12} />
				</Card>

				<Card
					title="INSTANCES"
					meta={instances.length > 0 ? `${instances.length} most recent` : undefined}
					flush={instances.length > 0}
				>
					<Instances instances={instances} hour12={hour12} />
				</Card>

				<Card title="FACTS">
					<Facts detail={detail} hour12={hour12} heading={null} />
				</Card>

				<Card title="PROVENANCE">
					<Provenance detail={detail} hour12={hour12} heading={null} />
				</Card>
			</div>
		</div>
	);
}
