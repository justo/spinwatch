import { useEffect, useState } from 'react';
import type { ScheduledMatch } from '@spinwatch/shared';
import { api, type CauseDetail, type CauseInstance, type CauseSource, type KbGuidance } from '../../api';
import { fmtDatetime } from '../../hooks/useTimeFormat';
import { ClockIcon } from '../ui/ClockIcon';
import {
	DurationCell,
	EMPTY,
	Field,
	GuidanceBlock,
	InstanceTableWrap,
	PoolTag,
	Section,
	StartedCell,
} from './sections';

// The process page's other template. A cause with no process has no facts and
// no KB verdict, so it explains what the source is instead.

const SOURCE_LABEL: Record<CauseSource, string> = { zfs: 'ZFS', txg: 'TXG', journal: 'JOURNAL' };

export const CAUSE_EXPLANATION: Record<CauseSource, string> = {
	zfs: 'ZFS maintenance runs inside the kernel: it has no process, no command line and touches no files, so it cannot be attributed the way an application can. What is known is when it ran, on which pool, and whether it is what spun the pool up.',
	txg: 'ZFS gathers writes into transaction groups and flushes them together. The write that caused this may have finished seconds earlier — the flush is what actually reached the disk, so it is what the wake is attributed to.',
	journal:
		'Recognised from a line this daemon wrote to the system journal rather than from a file access, so what is known is the daemon, when it spoke, and the line itself.',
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
				<div className="sw-detail-field-note">
					Each instance below is the window of a wake this was blamed for, not a run of its own — nothing watches this
					cause between wakes.
				</div>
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
					title="Started when this TrueNAS task was scheduled to run"
				>
					<ClockIcon size={11} />
					<span className="sw-detail-scheduled-name">{scheduled.name}</span>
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
		api.getCauseGuidance(source, name).then(
			r => live && setGuidance(r.guidance),
			() => {},
		);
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
	const { activity, kind } = detail;
	return (
		<Section title={heading}>
			<div className="sw-detail-stats" data-testid="cause-stats">
				<div>
					<b>{activity.instances.toLocaleString()}</b>
					<span>{kind === 'maintenance' ? 'runs recorded' : 'appearances'}</span>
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

export function CauseInstances({ detail, hour12 }: { detail: CauseDetail; hour12: boolean }) {
	const rows = detail.instances;
	if (rows.length === 0) {
		return <p className="sw-detail-prose sw-detail-empty">Nothing recorded under this name yet.</p>;
	}

	return (
		<InstanceTableWrap>
			<thead>
				<tr>
					<th>Started</th>
					<th>Duration</th>
					<th>Pool</th>
					<th>{detail.kind === 'maintenance' ? 'Woke disk' : 'Confidence'}</th>
					<th>Detail</th>
				</tr>
			</thead>
			<tbody>
				{rows.map((i: CauseInstance) => (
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
						<td className="sw-mono" data-label={detail.kind === 'maintenance' ? 'Woke disk' : 'Confidence'}>
							{detail.kind === 'maintenance' ? (i.wokeDisk ? 'yes' : 'no') : (i.confidence ?? '—')}
						</td>
						<td className="sw-mono" data-label="Detail">
							{i.detail ?? '—'}
						</td>
					</tr>
				))}
			</tbody>
		</InstanceTableWrap>
	);
}
