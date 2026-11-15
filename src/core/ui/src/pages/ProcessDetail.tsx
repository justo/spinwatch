import { useEffect, useState, type ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api, type CauseDetail, type IdentityDetail, type IdentityEvent } from '../api';
import { Card } from '../components/ui/Card';
import { useTimeFormat } from '../hooks/useTimeFormat';
import {
	Attachments,
	DurationCell,
	Facts,
	EventTableWrap,
	LifetimeActivity,
	PoolTag,
	Provenance,
	Recognition,
	StartedCell,
} from '../components/identity/sections';
import {
	CauseActivity,
	CauseExplanation,
	CauseGuidance,
	CauseEvents,
	CauseSourceBadge,
} from '../components/identity/CauseSections';
import { EventStrip } from '../components/identity/EventStrip';
import { parseDetailId } from '../components/identity/route';
import { fmtDur } from '../components/timeline/lib/format';

// Everything collected about one thing that keeps disks awake. Two templates:
// a process is described, a cause with no process is explained.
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

function Events({ events, hour12 }: { events: IdentityEvent[]; hour12: boolean }) {
	if (events.length === 0) {
		return (
			<p className="sw-detail-prose sw-detail-empty">
				No events recorded. Wakes attributed to this process are counted above; continuous attribution has to be on for
				individual runs to be recorded.
			</p>
		);
	}
	return (
		<EventTableWrap>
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
				{events.map(i => (
					<tr key={i.id}>
						<td className="sw-mono" data-label="Started">
							<StartedCell
								startedAt={i.startedAt}
								hour12={hour12}
								woke={i.wokeDisk}
								wokeTitle="This event spun the pool up"
							/>
						</td>
						<td className="sw-mono" data-label="Duration">
							<DurationCell startedAt={i.startedAt} endedAt={i.endedAt} />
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
							<PoolTag pool={i.pool} />
						</td>
						<td className="sw-mono" data-label="Dataset">
							{i.dataset ?? '—'}
						</td>
					</tr>
				))}
			</tbody>
		</EventTableWrap>
	);
}

// No FACTS or PROVENANCE: nothing captured, nothing to re-attribute.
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
					{detail.activity.events.toLocaleString()}{' '}
					{detail.kind === 'maintenance'
						? `run${detail.activity.events === 1 ? '' : 's'}`
						: `appearance${detail.activity.events === 1 ? '' : 's'}`}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</>
			}
		>
			<Card title="WHAT THIS IS">
				<CauseExplanation detail={detail} />
			</Card>

			{detail.guidance && (
				<Card title="GUIDANCE">
					<CauseGuidance guidance={detail.guidance} />
				</Card>
			)}

			<Card title="ACTIVITY" meta="all retained history">
				<CauseActivity detail={detail} hour12={hour12} />
				<EventStrip events={detail.events} hour12={hour12} />
			</Card>

			<Card
				title="EVENTS"
				meta={detail.events.length > 0 ? `${detail.events.length} most recent` : undefined}
				flush={detail.events.length > 0}
			>
				<CauseEvents detail={detail} hour12={hour12} />
			</Card>
		</Page>
	);
}

function ProcessTemplate({ id, siblings }: { id: number; siblings: number }) {
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<IdentityDetail | null>(null);
	const [events, setEvents] = useState<IdentityEvent[]>([]);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let live = true;
		setDetail(null);
		setEvents([]);
		setFailed(false);
		api.getIdentity(id).then(
			d => live && setDetail(d),
			() => live && setFailed(true),
		);
		// Its own request: the header should not wait on the unbounded list.
		api.getIdentityEvents(id).then(
			rows => live && setEvents(rows),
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
					{detail.activity.sessions.toLocaleString()} event{detail.activity.sessions === 1 ? '' : 's'}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</>
			}
		>
			{siblings > 1 && (
				<div className="sw-detail-note" data-testid="identity-sibling-note">
					Showing the busiest of <b>{siblings}</b> processes running under this name.
				</div>
			)}

			{/* Above RECOGNITION (#235): the specific name outranks the generic one. */}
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
				<EventStrip events={events} hour12={hour12} />
			</Card>

			<Card
				title="EVENTS"
				meta={events.length > 0 ? `${events.length} most recent` : undefined}
				flush={events.length > 0}
			>
				<Events events={events} hour12={hour12} />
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

	// A Wake Causes row groups by process *name*; the count says how many it
	// covered, so the page can qualify itself.
	const siblings = Number.parseInt(params.get('siblings') ?? '', 10);

	const target = parseDetailId(id);
	if (target === null) return <Failed what="detail" />;
	return target.kind === 'cause' ? (
		<CauseTemplate source={target.source} name={target.name} />
	) : (
		<ProcessTemplate id={target.id} siblings={siblings} />
	);
}
