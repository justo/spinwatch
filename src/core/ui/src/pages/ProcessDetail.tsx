import { useEffect, useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api, type CauseDetail, type IdentityDetail, type IdentityInstance } from '../api';
import { Card } from '../components/ui/Card';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { Attachments, Facts, LifetimeActivity, Provenance, Recognition } from '../components/identity/sections';
import {
	CauseActivity,
	CauseExplanation,
	CauseInstances,
	CauseSourceBadge,
} from '../components/identity/CauseSections';
import { InstanceStrip } from '../components/identity/InstanceStrip';
import { parseDetailId } from '../components/identity/route';
import { fmtDur } from '../components/timeline/lib/format';

// Everything SpinWatch has collected about one thing that keeps disks awake. The
// panel answers "what was that bar"; this answers "what is this thing".
//
// Two templates, because the data genuinely differs: a process has captured
// /proc facts, a knowledge-base verdict and its own recorded runs, while a cause
// with no process — ZFS maintenance, a txg flush, a journal daemon — has none of
// those and is explained rather than described.

// The chrome both templates share, so a failed load and a header look the same
// whichever kind the id names.
function Page({ title, meta, children }: { title: ReactNode; meta?: ReactNode; children: ReactNode }) {
	return (
		<div>
			<div className="page-header">
				<span className="page-title page-title--name sw-mono">{title}</span>
				{meta != null && <span className="header-meta">{meta}</span>}
			</div>
			<div className="page-content sw-proc-page">{children}</div>
		</div>
	);
}

const Loading = () => (
	<Page title="Detail">
		<div className="loading">Loading…</div>
	</Page>
);

const Failed = ({ what }: { what: string }) => (
	<Page title="Detail">
		<p className="sw-detail-prose sw-detail-empty">Could not load this {what}.</p>
	</Page>
);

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

// A cause with no process behind it. No FACTS or PROVENANCE — there is nothing
// captured and nothing to re-attribute — so the explanation takes their place.
function CauseTemplate({ source, name }: { source: CauseDetail['source']; name: string }) {
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<CauseDetail | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let live = true;
		setDetail(null);
		setFailed(false);
		api.getCause(source, name).then(
			d => live && setDetail(d),
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [source, name]);

	if (failed) return <Failed what="cause" />;
	if (detail === null) return <Loading />;

	return (
		<Page
			title={
				<>
					{detail.name} <CauseSourceBadge source={detail.source} />
				</>
			}
			meta={
				<>
					{detail.activity.instances.toLocaleString()}{' '}
					{detail.kind === 'maintenance'
						? `run${detail.activity.instances === 1 ? '' : 's'}`
						: `appearance${detail.activity.instances === 1 ? '' : 's'}`}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</>
			}
		>
			<Card title="WHAT THIS IS">
				<CauseExplanation detail={detail} />
			</Card>

			<Card title="ACTIVITY" meta="all retained history">
				<CauseActivity detail={detail} hour12={hour12} />
				<InstanceStrip instances={detail.instances} hour12={hour12} />
			</Card>

			<Card
				title="INSTANCES"
				meta={detail.instances.length > 0 ? `${detail.instances.length} most recent` : undefined}
				flush={detail.instances.length > 0}
			>
				<CauseInstances detail={detail} hour12={hour12} />
			</Card>
		</Page>
	);
}

function ProcessTemplate({ id, siblings }: { id: number; siblings: number }) {
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<IdentityDetail | null>(null);
	const [instances, setInstances] = useState<IdentityInstance[]>([]);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let live = true;
		setDetail(null);
		setInstances([]);
		setFailed(false);
		api.getIdentity(id).then(
			d => live && setDetail(d),
			() => live && setFailed(true),
		);
		// Its own request: the instance list is the one part that grows without
		// bound, and the header should not wait on it.
		api.getIdentityInstances(id).then(
			rows => live && setInstances(rows),
			() => {},
		);
		return () => {
			live = false;
		};
	}, [id]);

	if (failed) return <Failed what="process" />;
	if (detail === null) return <Loading />;

	const i = detail.identity;
	const comm = i.raw_process && i.raw_process !== i.process ? i.raw_process : null;

	return (
		<Page
			title={i.process || i.raw_process || 'Process'}
			meta={
				<>
					{comm && <span className="sw-mono">{comm} · </span>}
					{detail.activity.sessions.toLocaleString()} instance{detail.activity.sessions === 1 ? '' : 's'}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</>
			}
		>
			{siblings > 1 && (
				<div className="sw-detail-note" data-testid="identity-sibling-note">
					Showing the busiest of <b>{siblings}</b> processes running under this name.
				</div>
			)}

			{/* #235, above RECOGNITION for the same reason it is there in the panel:
			    the specific name outranks the generic description. */}
			{(detail.attachments ?? []).length > 0 && (
				<Card title="CONFIGURED ON THIS SYSTEM">
					<Attachments detail={detail} hour12={hour12} heading={null} />
				</Card>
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
		</Page>
	);
}

export default function ProcessDetail() {
	const { id } = useParams();
	const [params] = useSearchParams();

	// A Wake Causes row groups by process *name*, which several processes can
	// share; it passes the count so this page can say which one it is showing
	// rather than presenting one command line as though it described the group.
	const siblings = Number.parseInt(params.get('siblings') ?? '', 10);

	const target = parseDetailId(id);
	if (target === null) return <Failed what="detail" />;
	return target.kind === 'cause' ? (
		<CauseTemplate source={target.source} name={target.name} />
	) : (
		<ProcessTemplate id={target.id} siblings={siblings} />
	);
}
