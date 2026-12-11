import type { ReactNode } from 'react';
import type { CaptureBackend, IdentityDetail, KbGuidance } from '../../api';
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

const CAPTURE_LABEL: Record<CaptureBackend, string> = { file_events: 'file events', ebpf: 'eBPF' };

// fanotify counts file events with back-to-back repeats merged; eBPF counts every ZFS file-system call.
export const COUNT_LABEL: Record<'file_events' | 'calls' | 'mixed', { read: string; write: string }> = {
	file_events: { read: 'read events', write: 'write events' },
	calls: { read: 'read calls', write: 'write calls' },
	mixed: { read: 'reads', write: 'writes' },
};

function countUnit(capturedBy: CaptureBackend[] | undefined): keyof typeof COUNT_LABEL {
	const file = capturedBy?.includes('file_events');
	const ebpf = capturedBy?.includes('ebpf');
	return file && !ebpf ? 'file_events' : ebpf && !file ? 'calls' : 'mixed';
}

export function captureLabel(capturedBy: CaptureBackend[] | undefined): string | null {
	return capturedBy?.length ? capturedBy.map(c => CAPTURE_LABEL[c]).join(' and ') : null;
}

function missingCommand(parent: string, capturedBy: CaptureBackend[] = []): string {
	if (parent === 'kthreadd') return 'none: kernel threads have no command line';
	const ebpf = capturedBy.includes('ebpf');
	const fileEvents = capturedBy.includes('file_events');
	if (ebpf && fileEvents) return 'not captured: the process exited before either capture could read it';
	if (ebpf) return 'not captured: the process exited before eBPF capture could read it, or its exec event was lost';
	if (fileEvents)
		return 'not captured: the process exited before file-event capture read it, or the record predates command-line capture';
	return 'not captured';
}

export function CommandLine({
	value,
	parent = '',
	capturedBy,
}: {
	value: string;
	parent?: string;
	capturedBy?: CaptureBackend[];
}) {
	if (!value) {
		return <div className="sw-detail-cmdline sw-detail-empty">{missingCommand(parent, capturedBy)}</div>;
	}
	return <code className="sw-detail-cmdline">{value}</code>;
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

export function inContainer(i: IdentityDetail['identity']): boolean {
	return Boolean(i.container_id || i.container_name || i.runtime);
}

export function ContainerFields({
	identity: i,
	showId = true,
}: {
	identity: IdentityDetail['identity'];
	showId?: boolean;
}) {
	return (
		<>
			{/* The app and the role within it (#172), the readable form of a container
			    name like ix-immich-pgvecto-1; the raw name below matches `docker ps`. */}
			<Field label="app" mono>
				{orDash(containerIdentityLabel({ composeProject: i.compose_project, composeService: i.compose_service }))}
			</Field>
			<Field label="container" mono>
				{orDash(i.container_name)}
			</Field>
			<Field label="image" mono>
				{orDash(i.container_image)}
			</Field>
			{showId && (
				<Field label="container id" mono>
					{i.container_id ? <span title={i.container_id}>{i.container_id.slice(0, 12)}</span> : EMPTY}
				</Field>
			)}
			<Field label="runtime" mono>
				{orDash(i.runtime)}
			</Field>
		</>
	);
}

// What we decided this is, and what to do about it. An unrecognised identity reads
// "Not recognised" on the process page; the panel passes hideUnrecognised and drops it.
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
	detail: Pick<IdentityDetail, 'activity' | 'captured_by'>;
	hour12: boolean;
	heading?: string | null;
}) {
	const { activity } = detail;
	const label = COUNT_LABEL[countUnit(detail.captured_by)];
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
					<span>{label.read}</span>
				</div>
				<div>
					<b>{activity.writes.toLocaleString()}</b>
					<span>{label.write}</span>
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
					<span className="sw-detail-field-label">first command line seen</span>
					<CommandLine value={i.command_line} parent={i.parent_process} capturedBy={detail.captured_by} />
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
				<ContainerFields identity={i} />
				<Field label="path" mono>
					<span className="sw-detail-path">{orDash(i.sample_path)}</span>
				</Field>
				<Field label="pools" mono>
					{detail.activity.pools.length > 0 ? detail.activity.pools.join(', ') : EMPTY}
				</Field>
				<Field label="first seen">{fmtDatetime(i.first_seen, hour12)}</Field>
				<Field label="last seen">{fmtDatetime(i.last_seen, hour12)}</Field>
				<Field label="captured by">{orDash(captureLabel(detail.captured_by))}</Field>
			</Section>
		</>
	);
}
