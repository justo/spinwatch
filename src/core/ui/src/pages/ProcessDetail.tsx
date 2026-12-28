import { useCallback, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { containerIdentityLabel } from '@spinwatch/shared';
import { api, type CauseDetail, type IdentityEvent, type ProcessGroupMember } from '../api';
import { Card } from '../components/ui/Card';
import { useTimeFormat } from '../hooks/useTimeFormat';
import {
	DurationCell,
	Facts,
	EventTableWrap,
	GuidanceBlock,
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
import { parseDetailId, processGroupPath, processPath } from '../components/identity/route';
import { fmtDatetime } from '../hooks/useTimeFormat';
import { fmtDur } from '../components/timeline/lib/format';
import { RequestError } from '../components/ui/RequestError';
import { useRequest } from '../hooks/useRequest';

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

const Failed = ({ what, retry, pending }: { what: string; retry?: () => void; pending?: boolean }) => (
	<Page title="Detail">
		{retry ? (
			<RequestError retry={retry} pending={pending}>
				Could not load this {what}.
			</RequestError>
		) : (
			<p className="sw-detail-prose sw-detail-empty">Could not load this {what}.</p>
		)}
	</Page>
);

// Process strips and durations end at observed I/O. Older servers only give
// us a start time until the session closes.
function observedEvents(events: IdentityEvent[] = []) {
	return events.map(e => (e.endedAt === null ? { ...e, endedAt: e.lastActivityAt ?? e.startedAt } : e));
}

function Events({ events, total, hour12 }: { events: IdentityEvent[]; total: number; hour12: boolean }) {
	if (events.length === 0) {
		return (
			<p className="sw-detail-prose sw-detail-empty">
				{total > 0
					? 'These events are too old to list. Activity sessions in Settings sets how long they are kept.'
					: 'No events recorded. Turn on Track pool activity in Settings to record them.'}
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
	const readDetail = useCallback(() => api.getCause(source, name), [source, name]);
	const { data: detail, error, status, retry, pending } = useRequest(readDetail);

	if (error) return <Failed what="cause" {...(status === 404 ? {} : { retry, pending })} />;
	if (!detail) return <Loading />;

	return (
		<Page
			title={
				<>
					{detail.name} <CauseSourceBadge source={detail.source} />
				</>
			}
			meta={
				<>
					{detail.activity.events.toLocaleString()} event{detail.activity.events === 1 ? '' : 's'}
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

function ProcessTemplate({ id }: { id: number }) {
	const { hour12 } = useTimeFormat();
	const readDetail = useCallback(() => api.getIdentity(id), [id]);
	const { data: detail, error, status, retry, pending } = useRequest(readDetail);
	const readEvents = useCallback(() => api.getIdentityEvents(id), [id]);
	const eventRequest = useRequest(readEvents);
	const events = observedEvents(eventRequest.data);

	if (error) return <Failed what="process" {...(status === 404 ? {} : { retry, pending })} />;
	if (!detail) return <Loading />;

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
			{(detail.group_size ?? 0) > 1 && (
				<div className="sw-detail-note" data-testid="identity-sibling-note">
					One of <b>{detail.group_size}</b> processes named{' '}
					<span className="sw-mono">{i.process || i.raw_process}</span>.{' '}
					<Link to={processGroupPath(i.process || i.raw_process)}>See them together</Link>
				</div>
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
				{eventRequest.error ? (
					<RequestError retry={eventRequest.retry} pending={eventRequest.pending}>
						Could not load events.
					</RequestError>
				) : eventRequest.data ? (
					<Events events={events} total={detail.activity.sessions} hour12={hour12} />
				) : (
					<div className="loading">Loading…</div>
				)}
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
	const target = parseDetailId(id);
	if (target === null) return <Failed what="detail" />;
	return target.kind === 'cause' ? (
		<CauseTemplate source={target.source} name={target.name} />
	) : (
		<ProcessTemplate id={target.id} />
	);
}

function appOf(m: ProcessGroupMember): string | null {
	return containerIdentityLabel({
		composeProject: m.compose_project,
		composeService: m.compose_service,
		containerName: m.container_name,
	});
}

// One row per member: the fields that tell members apart, and what each did.
function Members({ members, hour12 }: { members: ProcessGroupMember[]; hour12: boolean }) {
	return (
		<EventTableWrap>
			<thead>
				<tr>
					<th>Captured as</th>
					<th>Command line</th>
					<th>App</th>
					<th>Wakes</th>
					<th>Events</th>
					<th>Last seen</th>
				</tr>
			</thead>
			<tbody>
				{members.map(m => (
					<tr key={m.id}>
						<td className="sw-mono" data-label="Captured as">
							<Link to={processPath(m.id)} className="sw-linkish">
								{m.raw_process || m.process}
							</Link>
						</td>
						<td className="sw-mono sw-detail-cmd-cell" data-label="Command line" title={m.command_line}>
							{m.command_line || '—'}
						</td>
						<td data-label="App">{appOf(m) ?? '—'}</td>
						<td className="sw-mono" data-label="Wakes">
							{m.wakes.toLocaleString()}
						</td>
						<td className="sw-mono" data-label="Events">
							{m.sessions.toLocaleString()}
						</td>
						<td className="sw-mono" data-label="Last seen">
							{fmtDatetime(m.last_seen, hour12)}
						</td>
					</tr>
				))}
			</tbody>
		</EventTableWrap>
	);
}

// Every process listed under one name (#573). A name with one member is that process's own page.
function GroupTemplate({ name }: { name: string }) {
	const { hour12 } = useTimeFormat();
	const readDetail = useCallback(() => api.getProcessGroup(name), [name]);
	const { data: detail, error, status, retry, pending } = useRequest(readDetail);
	const readEvents = useCallback(() => api.getProcessGroupEvents(name), [name]);
	const eventRequest = useRequest(readEvents);
	const events = observedEvents(eventRequest.data);

	if (error) return <Failed what="process" {...(status === 404 ? {} : { retry, pending })} />;
	if (!detail) return <Loading />;

	if (detail.members.length === 1) return <ProcessTemplate id={detail.members[0]!.id} />;

	const n = detail.members.length;
	return (
		<Page
			title={detail.name}
			meta={
				<>
					{n} processes · {detail.activity.sessions.toLocaleString()} event
					{detail.activity.sessions === 1 ? '' : 's'}
					{detail.activity.pools.length > 0 && ` · ${detail.activity.pools.join(', ')}`}
				</>
			}
		>
			<Card title="RECOGNITION">
				{detail.programs.length === 0 ? (
					<p className="sw-detail-prose sw-detail-unknown">
						Not recognised. Each process below links to everything SpinWatch captured about it.
					</p>
				) : (
					detail.programs.map(p => <GuidanceBlock key={p.id} guidance={p} />)
				)}
			</Card>

			<Card title="ACTIVITY" meta={`all ${n} processes · all retained history`}>
				<LifetimeActivity detail={detail} hour12={hour12} heading={null} />
				<EventStrip events={events} hour12={hour12} />
			</Card>

			<Card title="PROCESSES" meta={`${n} under this name`} flush>
				<Members members={detail.members} hour12={hour12} />
			</Card>

			<Card
				title="EVENTS"
				meta={events.length > 0 ? `${events.length} most recent` : undefined}
				flush={events.length > 0}
			>
				{eventRequest.error ? (
					<RequestError retry={eventRequest.retry} pending={eventRequest.pending}>
						Could not load events.
					</RequestError>
				) : eventRequest.data ? (
					<Events events={events} total={detail.activity.sessions} hour12={hour12} />
				) : (
					<div className="loading">Loading…</div>
				)}
			</Card>
		</Page>
	);
}

export function ProcessGroupDetail() {
	const { name } = useParams();
	if (!name) return <Failed what="process" />;
	return <GroupTemplate name={name} />;
}
