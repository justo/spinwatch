import { useEffect, useState, type ReactNode } from 'react';
import type { DatasetAttachment, IdentityDetail, KbGuidance } from '../../api';
import { fmtDatetime } from '../../hooks/useTimeFormat';
import { fmtDur } from '../timeline/lib/format';
import { containerIdentityLabel, systemdUnitLabel } from '@spinwatch/shared';

// What both identity surfaces render — the slide-in, which shows one detected
// event, and the process page behind it — so a field means the same thing in
// both places.

// Categories are a UI grouping, so they get UI words rather than the raw token.
const CATEGORY_LABEL: Record<string, string> = {
	poller: 'Polling daemon',
	indexer: 'Indexer',
	backup: 'Backup',
	'media-scan': 'Media scan',
	client: 'Client',
	system: 'System',
};

export function Field({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
	return (
		<div className="sw-detail-field">
			<span className="sw-detail-field-label">{label}</span>
			<span className={'sw-detail-field-value' + (mono ? ' sw-mono' : '')}>{children}</span>
		</div>
	);
}

export const EMPTY = <span className="sw-detail-empty">—</span>;

// A value that may legitimately be absent. Blank strings from the DB and nulls
// are the same thing to a reader, so they render identically.
export function orDash(v: string | null | undefined): ReactNode {
	return v ? v : EMPTY;
}

// Gated on the label, not the path: an older row may hold '/', which names no
// unit and would otherwise render an empty tooltip.
export function UnitField({ cgroupPath }: { cgroupPath: string }): ReactNode {
	const unit = systemdUnitLabel(cgroupPath);
	if (!unit) return EMPTY;
	return <span title={cgroupPath}>{unit}</span>;
}

// The command line is the field that proves *why* an identity is called what it
// is, so it is the one thing here that is worth copying out to a terminal.
export function CommandLine({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);

	if (!value) {
		return (
			<div className="sw-detail-cmdline sw-detail-empty">
				not captured — this identity predates command-line capture
			</div>
		);
	}

	// Clipboard access is unavailable over plain HTTP on a non-localhost origin,
	// which is exactly how a NAS app tends to be reached. Hide the control there
	// rather than offer a button that silently fails; the text is selectable.
	const canCopy = typeof navigator !== 'undefined' && !!navigator.clipboard;

	return (
		<div className="sw-detail-cmdline-wrap">
			<code className="sw-detail-cmdline">{value}</code>
			{canCopy && (
				<button
					type="button"
					className="sw-detail-copy"
					onClick={() => {
						navigator.clipboard.writeText(value).then(
							() => setCopied(true),
							() => {},
						);
					}}
				>
					{copied ? 'copied' : 'copy'}
				</button>
			)}
		</div>
	);
}

// Shared by every event table (a process's own runs, a cause's) so the same
// cell reads the same way — and behaves the same on a still-running row —
// wherever it appears.
export function EventTableWrap({ children }: { children: ReactNode }) {
	return (
		<div className="sw-table-wrap">
			<table className="sw-table sw-table--stack">{children}</table>
		</div>
	);
}

export function StartedCell({
	startedAt,
	hour12,
	woke,
	wokeTitle,
}: {
	startedAt: number;
	hour12: boolean;
	woke: boolean;
	wokeTitle: string;
}) {
	return (
		<>
			{fmtDatetime(startedAt, hour12)}
			{woke && (
				<span className="sw-woke-tag" title={wokeTitle}>
					WOKE
				</span>
			)}
		</>
	);
}

export function DurationCell({ startedAt, endedAt }: { startedAt: number; endedAt: number | null }) {
	if (endedAt === null) return <span style={{ color: 'var(--ok)' }}>running</span>;
	return <>{fmtDur((endedAt - startedAt) * 1000)}</>;
}

export function PoolTag({ pool }: { pool: string | null }) {
	return <span className="sw-pool-tag">{pool ?? '—'}</span>;
}

// `title` is null where the surface already carries one — a card head on the
// process page — so the same section does not announce itself twice.
export function Section({ title, children }: { title: string | null; children: ReactNode }) {
	return (
		<section className="sw-detail-section">
			{title !== null && <span className="eyebrow">{title}</span>}
			{children}
		</section>
	);
}

// Configuration on the datasets this process touched, not a claim the two are related.
export const ATTACHMENTS_HEADING = 'ALSO ON THESE DATASETS';

// Above RECOGNITION deliberately (#235): the KB answers "what is rclone", true
// of every NAS; this answers "what is it on yours". Absent for most identities,
// which is ordinary rather than a gap — hence no empty state.
export function Attachments({
	detail,
	hour12,
	heading = ATTACHMENTS_HEADING,
}: {
	detail: Pick<IdentityDetail, 'attachments'>;
	hour12: boolean;
	heading?: string | null;
}) {
	const attachments = detail.attachments ?? [];
	if (attachments.length === 0) return null;

	// Led by something the operator has since deleted, the panel would read as
	// stale rather than as history. Current first.
	const current = attachments.filter(a => a.retired_at === null);
	const retired = attachments.filter(a => a.retired_at !== null);

	return (
		<Section title={heading}>
			<ul className="sw-detail-attachments">
				{current.map(a => (
					<AttachmentRow key={attachmentKey(a)} attachment={a} />
				))}
				{/* last_seen_at, not retired_at: a mass retire stamps every row with the moment
				    core gave up, not the moment each share actually went away. */}
				{retired.map(a => (
					<AttachmentRow key={attachmentKey(a)} attachment={a} retiredLabel={fmtDatetime(a.last_seen_at, hour12)} />
				))}
			</ul>
			<div className="sw-detail-field-note">
				configured in TrueNAS on the datasets this process touched — not inferred from activity, and not necessarily
				related to it
			</div>
		</Section>
	);
}

// `retired_at` is part of the key because an attachment that comes back opens a
// fresh row beside the retired one — same dataset, type, service and names.
function attachmentKey(a: DatasetAttachment): string {
	return [a.dataset, a.type, a.service, a.names.join(','), a.retired_at ?? ''].join('\x1f');
}

function AttachmentRow({ attachment, retiredLabel }: { attachment: DatasetAttachment; retiredLabel?: string }) {
	const { type, names, dataset, path, service } = attachment;
	return (
		<li className={'sw-detail-attachment' + (retiredLabel ? ' sw-detail-attachment--retired' : '')}>
			<div className="sw-detail-attachment-head">
				<span className="sw-detail-label">{names.join(', ')}</span>
				<span className="sw-detail-chip" title={service || undefined}>
					{type}
				</span>
			</div>
			{/* The mountpoint on hover: how someone confirms it is the share they meant. */}
			<div className="sw-detail-attachment-meta sw-mono" title={path || undefined}>
				{dataset}
			</div>
			{retiredLabel && <div className="sw-detail-attachment-meta">no longer configured — last seen {retiredLabel}</div>}
		</li>
	);
}

// What we decided this is, and what to do about it. Absent for an unrecognised
// identity — which is not an error state but the case where the facts below
// matter most, so it says so plainly and points down rather than apologising.
export function Recognition({
	detail,
	heading = 'RECOGNITION',
	hideUnrecognised = false,
}: {
	detail: IdentityDetail;
	heading?: string | null;
	hideUnrecognised?: boolean;
}) {
	const { program, stale_cause } = detail;

	if (!program) {
		if (hideUnrecognised && !stale_cause) return null;
		return (
			<Section title={heading}>
				<p className="sw-detail-prose sw-detail-unknown">
					{stale_cause ? (
						<>
							Was <code className="sw-mono">{stale_cause}</code>, which this version no longer defines.
						</>
					) : (
						<>Not recognised.</>
					)}
				</p>
			</Section>
		);
	}

	return (
		<Section title={heading}>
			<GuidanceBlock guidance={program} />
		</Section>
	);
}

// What we say about something once identified, however it was identified (#182).
export function GuidanceBlock({ guidance }: { guidance: KbGuidance }) {
	return (
		<div data-testid="guidance">
			<div className="sw-detail-chips">
				<span className="sw-detail-label">{guidance.label}</span>
				<span className="sw-detail-chip">{CATEGORY_LABEL[guidance.category] ?? guidance.category}</span>
				{/* The field that stops "your NAS is doing its job" reading as a fault. */}
				{guidance.expected && (
					<span className="sw-detail-chip sw-detail-chip--expected" title="Touching a pool is by design here">
						EXPECTED
					</span>
				)}
			</div>
			{guidance.advice && <p className="sw-detail-prose">{guidance.advice}</p>}
			{(guidance.docs_url || guidance.sources.length > 0) && (
				<div className="sw-detail-links">
					{guidance.docs_url && (
						<a href={guidance.docs_url} target="_blank" rel="noreferrer">
							documentation ↗
						</a>
					)}
					{guidance.sources.map((s, i) => (
						<a key={s} href={s} target="_blank" rel="noreferrer">
							source {guidance.sources.length > 1 ? i + 1 : ''}↗
						</a>
					))}
				</div>
			)}
		</div>
	);
}

// Why this identity carries the label it does. Only *transitions* are stored, so
// an empty trail is the common healthy case and has to read as one rather than
// as missing data.
export function Provenance({
	detail,
	hour12,
	heading = 'PROVENANCE',
}: {
	detail: IdentityDetail;
	hour12: boolean;
	heading?: string | null;
}) {
	const { audit } = detail;

	return (
		<Section title={heading}>
			{audit.length === 0 ? (
				<p className="sw-detail-prose sw-detail-empty">No changes since first seen.</p>
			) : (
				<ol className="sw-detail-audit">
					{audit.map(a => (
						<li key={`${a.at}-${a.kb_fingerprint}`}>
							<div className="sw-detail-audit-head">
								<span className="sw-mono">{a.old_cause ?? 'unrecognised'}</span>
								<span className="sw-detail-arrow">→</span>
								<span className="sw-mono">{a.new_cause ?? 'unrecognised'}</span>
							</div>
							<div className="sw-detail-audit-meta">
								{fmtDatetime(a.at, hour12)}
								{a.trigger && ` · ${a.trigger}`}
								{a.matched_signature !== null && ` · signature ${a.matched_signature}`}
								{a.rows_affected > 0 && ` · ${a.rows_affected.toLocaleString()} rows`}
							</div>
							{a.candidates.length > 1 && (
								<div className="sw-detail-audit-meta">
									also matched: {a.candidates.map(c => `${c.id} (${c.specificity})`).join(', ')}
								</div>
							)}
						</li>
					))}
				</ol>
			)}
		</Section>
	);
}

export function LifetimeActivity({
	detail,
	hour12,
	heading = 'ACTIVITY',
}: {
	detail: Pick<IdentityDetail, 'activity'>;
	hour12: boolean;
	heading?: string | null;
}) {
	const { activity } = detail;
	return (
		<Section title={heading}>
			<div className="sw-detail-stats">
				<div>
					<b>{activity.sessions.toLocaleString()}</b>
					<span>events</span>
				</div>
				<div>
					<b>{activity.wakes.toLocaleString()}</b>
					<span>wakes caused</span>
				</div>
				<div>
					<b>{activity.reads.toLocaleString()}</b>
					{/* "read events", not "reads": these count fanotify events, which the
					    probe coalesces to one per (pid, path, op) per second. Naming the
					    unit stops the figure being read as bytes or as a file count. */}
					<span>read events</span>
				</div>
				<div>
					<b>{activity.writes.toLocaleString()}</b>
					<span>write events</span>
				</div>
			</div>
			{/* Said out loud because a figure that silently meant "the last 24h"
			    would invite the wrong conclusion: these are unbounded by any
			    window the reader arrived from. */}
			<div className="sw-detail-field-note">across all retained history</div>
			<Field label="first activity">
				{activity.firstActivityAt === null ? EMPTY : fmtDatetime(activity.firstActivityAt, hour12)}
			</Field>
			<Field label="last activity">
				{activity.lastActivityAt === null ? EMPTY : fmtDatetime(activity.lastActivityAt, hour12)}
			</Field>
		</Section>
	);
}

// Everything captured about the process itself: what it was called, what
// started it, and where it was running.
export function Facts({
	detail,
	hour12,
	heading = 'FACTS',
}: {
	detail: IdentityDetail;
	hour12: boolean;
	heading?: string | null;
}) {
	const i = detail.identity;
	return (
		<>
			<Section title={heading}>
				<div className="sw-detail-field sw-detail-field--stack">
					<span className="sw-detail-field-label">command line</span>
					<CommandLine value={i.command_line} />
				</div>
				<Field label="captured comm" mono>
					{orDash(i.raw_process)}
				</Field>
				<Field label="parent" mono>
					{orDash(i.parent_process)}
				</Field>
				{/* What launched this process (#176). Worth showing even — especially
				    — when the knowledge base recognised nothing: "unrecognised, but
				    middlewared.service started it" is most of what someone needs to
				    go and look, where a bare unknown comm is a dead end. The unit
				    name is shown with the full cgroup path on hover, the same
				    treatment container id gets. */}
				<Field label="unit" mono>
					<UnitField cgroupPath={i.cgroup_path} />
				</Field>
				<Field label="uid" mono>
					{i.user_id === null ? EMPTY : i.user_id}
				</Field>
				{/* The app and the role within it (#172), which is the readable form
				    of a container name like ix-immich-pgvecto-1. The raw name is
				    still shown below it — that is what matches `docker ps`. */}
				<Field label="app" mono>
					{orDash(containerIdentityLabel({ composeProject: i.compose_project, composeService: i.compose_service }))}
				</Field>
				<Field label="container" mono>
					{orDash(i.container_name)}
				</Field>
				<Field label="image" mono>
					{orDash(i.container_image)}
				</Field>
				<Field label="container id" mono>
					{/* Truncated to the 12 chars every other surface shows, with the
					    full value on hover. */}
					{i.container_id ? <span title={i.container_id}>{i.container_id.slice(0, 12)}</span> : EMPTY}
				</Field>
				<Field label="runtime" mono>
					{orDash(i.runtime)}
				</Field>
				<div className="sw-detail-field sw-detail-field--stack">
					<span className="sw-detail-field-label">sample path</span>
					<span className="sw-detail-field-value sw-mono sw-detail-path">{orDash(i.sample_path)}</span>
				</div>
				<Field label="pools" mono>
					{detail.activity.pools.length > 0 ? detail.activity.pools.join(', ') : EMPTY}
				</Field>
				<Field label="first seen">{fmtDatetime(i.first_seen, hour12)}</Field>
				<Field label="last seen">{fmtDatetime(i.last_seen, hour12)}</Field>
			</Section>
		</>
	);
}
