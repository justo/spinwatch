import { useEffect, useState } from 'react';
import { scheduledLabel, type ScheduledMatch } from '@spinwatch/shared';
import { api, type CauseDetail, type CauseEvent, type CauseSource, type KbGuidance } from '../../api';
import { fmtDatetime } from '../../hooks/useTimeFormat';
import { ClockIcon } from '../ui/ClockIcon';
import { DurationCell, EMPTY, Field, GuidanceBlock, EventTableWrap, PoolTag, Section, StartedCell } from './sections';

// The process page's other template. A cause with no process has no facts and
// no KB verdict, so it explains what the source is instead.

const SOURCE_LABEL: Record<CauseSource, string> = { zfs: 'ZFS', txg: 'TXG', journal: 'JOURNAL' };

export const CAUSE_EXPLANATION: Record<CauseSource, string> = {
	zfs: 'ZFS maintenance runs inside the kernel, so it has no process or files to show.',
	txg: 'ZFS grouped pending changes and wrote them to disk in one flush.',
	journal: 'SpinWatch found this activity in the system journal.',
};

export function CauseSourceBadge({ source }: { source: CauseSource }) {
	return (
		<span className="sw-detail-chip" title={CAUSE_EXPLANATION[source]} data-testid="cause-source">
			{SOURCE_LABEL[source]}
		</span>
	);
}

export function CauseExplanation({ detail, heading = null }: { detail: CauseDetail; heading?: string | null }) {
	return (
		<Section title={heading}>
			<p className="sw-detail-prose">{CAUSE_EXPLANATION[detail.source]}</p>
			{detail.kind === 'attribution' && (
				<div className="sw-detail-field-note">Events include both wake causes and related activity.</div>
			)}
		</Section>
	);
}

// The platform's specific name above the KB's generic meaning (#235's layering):
// a #236 schedule match first, when there is one, then the guidance.
export function CauseGuidance({
	guidance,
	scheduled = null,
	heading = null,
}: {
	guidance: KbGuidance | null;
	scheduled?: ScheduledMatch | null;
	heading?: string | null;
}) {
	if (!guidance && !scheduled) return null;
	return (
		<Section title={heading}>
			{scheduled && (
				<div
					className="sw-detail-scheduled"
					data-testid="cause-scheduled"
					title={
						scheduled.running
							? 'TrueNAS recorded this job running at the time of the activity'
							: 'Started when this TrueNAS task was scheduled to run'
					}
				>
					<ClockIcon size={11} />
					<span className="sw-detail-scheduled-name">{scheduledLabel(scheduled)}</span>
					<span className="sw-detail-scheduled-when">{scheduled.schedule}</span>
				</div>
			)}
			{guidance && <GuidanceBlock guidance={guidance} />}
		</Section>
	);
}

// Null until the server answers, and on any failure: guidance is an addition to
// the panel, never a reason it cannot render.
export function useCauseGuidance(source: CauseSource, name: string): KbGuidance | null {
	const [guidance, setGuidance] = useState<KbGuidance | null>(null);
	useEffect(() => {
		let live = true;
		setGuidance(null);
		api
			.getCauseGuidance(source, name)
			.then(r => live && setGuidance(r.guidance))
			.catch(() => {
				// Guidance is optional: a failed read leaves it hidden.
			});
		return () => {
			live = false;
		};
	}, [source, name]);
	return guidance;
}

export function CauseActivity({
	detail,
	hour12,
	heading = null,
}: {
	detail: CauseDetail;
	hour12: boolean;
	heading?: string | null;
}) {
	const { activity } = detail;
	return (
		<Section title={heading}>
			<div className="sw-detail-stats" data-testid="cause-stats">
				<div>
					<b>{activity.events.toLocaleString()}</b>
					<span>events recorded</span>
				</div>
				<div>
					<b>{activity.wakes.toLocaleString()}</b>
					<span>wakes caused</span>
				</div>
				<div>
					<b>{activity.pools.length.toLocaleString()}</b>
					<span>pools</span>
				</div>
			</div>
			<div className="sw-detail-field-note">across all retained history</div>
			<Field label="pools" mono>
				{activity.pools.length > 0 ? activity.pools.join(', ') : EMPTY}
			</Field>
			<Field label="first activity">
				{activity.firstActivityAt === null ? EMPTY : fmtDatetime(activity.firstActivityAt, hour12)}
			</Field>
			<Field label="last activity">
				{activity.lastActivityAt === null ? EMPTY : fmtDatetime(activity.lastActivityAt, hour12)}
			</Field>
		</Section>
	);
}

export function CauseEvents({ detail, hour12 }: { detail: CauseDetail; hour12: boolean }) {
	const rows = detail.events;
	if (rows.length === 0) {
		return <p className="sw-detail-prose sw-detail-empty">Nothing recorded under this name yet.</p>;
	}

	return (
		<EventTableWrap>
			<thead>
				<tr>
					<th>Started</th>
					<th>Duration</th>
					<th>Pool</th>
					<th>{detail.kind === 'maintenance' ? 'Woke disk' : 'Role'}</th>
					<th>Detail</th>
				</tr>
			</thead>
			<tbody>
				{rows.map((i: CauseEvent) => (
					<tr key={i.id}>
						<td className="sw-mono" data-label="Started">
							<StartedCell
								startedAt={i.startedAt}
								hour12={hour12}
								woke={i.wokeDisk}
								wokeTitle="This is what spun the pool up"
							/>
						</td>
						<td className="sw-mono" data-label="Duration">
							<DurationCell startedAt={i.startedAt} endedAt={i.endedAt} />
						</td>
						<td className="sw-mono" data-label="Pool">
							<PoolTag pool={i.pool} />
						</td>
						<td className="sw-mono" data-label={detail.kind === 'maintenance' ? 'Woke disk' : 'Role'}>
							{detail.kind === 'maintenance' ? (i.wokeDisk ? 'yes' : 'no') : i.wokeDisk ? 'Waker' : 'Related activity'}
						</td>
						<td className="sw-mono" data-label="Detail">
							{i.detail ?? '—'}
						</td>
					</tr>
				))}
			</tbody>
		</EventTableWrap>
	);
}
