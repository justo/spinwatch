import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type IdentityActivity, type IdentityDetail } from '../api';
import { useStore, selectSelectedDetail } from '../store';
import type { DetailView, MaintenanceSelection } from '../store/identitySlice';
import type { SessionSpan } from './timeline/lib/processSelection';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { containerIdentityLabel, maintenanceLabel, systemdUnitLabel } from '@spinwatch/shared';
import { fmtDur } from './timeline/lib/format';

// Identity detail panel (#171) — the surface for everything SpinWatch captures
// about one process and everything the knowledge base knows about it.
//
// It is a slide-in rather than a richer tooltip for three reasons, all in the
// issue: a command line alone runs to hundreds of characters and stops being a
// tooltip; hover is not an interaction a phone has, and the original report for
// #78 was a phone screenshot; and one panel keyed on an identity answers the
// same question asked from the timeline, the Events table and the Wake Causes
// card, where three bespoke tooltips would not.
//
// Layout is class-driven (see `.sw-drawer*` in index.css) rather than inline,
// because the panel is a side sheet on a desktop and a bottom sheet on a phone,
// and a media query cannot be expressed in a style prop.

// Categories are a UI grouping, so they get UI words rather than the raw token.
const CATEGORY_LABEL: Record<string, string> = {
	poller: 'Polling daemon',
	indexer: 'Indexer',
	backup: 'Backup',
	'media-scan': 'Media scan',
	client: 'Client',
	system: 'System',
};

function Field({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
	return (
		<div className="sw-drawer-field">
			<span className="sw-drawer-field-label">{label}</span>
			<span className={'sw-drawer-field-value' + (mono ? ' sw-mono' : '')}>{children}</span>
		</div>
	);
}

const EMPTY = <span className="sw-drawer-empty">—</span>;

// A value that may legitimately be absent. Blank strings from the DB and nulls
// are the same thing to a reader, so they render identically.
function orDash(v: string | null | undefined): ReactNode {
	return v ? v : EMPTY;
}

// Gated on the label, not the path: an older row may hold '/', which names no
// unit and would otherwise render an empty tooltip.
function UnitField({ cgroupPath }: { cgroupPath: string }): ReactNode {
	const unit = systemdUnitLabel(cgroupPath);
	if (!unit) return EMPTY;
	return <span title={cgroupPath}>{unit}</span>;
}

// The command line is the field that proves *why* an identity is called what it
// is, so it is the one thing here that is worth copying out to a terminal.
function CommandLine({ value }: { value: string }) {
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);

	if (!value) {
		return (
			<div className="sw-drawer-cmdline sw-drawer-empty">
				not captured — this identity predates command-line capture
			</div>
		);
	}

	// Clipboard access is unavailable over plain HTTP on a non-localhost origin,
	// which is exactly how a NAS app tends to be reached. Hide the control there
	// rather than offer a button that silently fails; the text is selectable.
	const canCopy = typeof navigator !== 'undefined' && !!navigator.clipboard;

	return (
		<div className="sw-drawer-cmdline-wrap">
			<code className="sw-drawer-cmdline">{value}</code>
			{canCopy && (
				<button
					type="button"
					className="sw-drawer-copy"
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

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="sw-drawer-section">
			<span className="eyebrow">{title}</span>
			{children}
		</section>
	);
}

// What we decided this is, and what to do about it. Absent for an unrecognised
// identity — which is not an error state but the case where the facts below
// matter most, so it says so plainly and points down rather than apologising.
function Recognition({ detail }: { detail: IdentityDetail }) {
	const { program, stale_cause } = detail;

	if (!program) {
		return (
			<Section title="RECOGNITION">
				<p className="sw-drawer-prose sw-drawer-unknown">
					{stale_cause ? (
						<>
							Previously recognised as <code className="sw-mono">{stale_cause}</code>, which this build's knowledge base
							no longer defines. The captured facts below are current.
						</>
					) : (
						<>Not recognised. The captured facts below are everything SpinWatch knows about this process.</>
					)}
				</p>
			</Section>
		);
	}

	return (
		<Section title="RECOGNITION">
			<div className="sw-drawer-chips">
				<span className="sw-drawer-label">{program.label}</span>
				<span className="sw-drawer-chip">{CATEGORY_LABEL[program.category] ?? program.category}</span>
				{/* The field that stops "your NAS is doing its job" reading as a fault. */}
				{program.expected && (
					<span className="sw-drawer-chip sw-drawer-chip--expected" title="This program touching a pool is by design">
						EXPECTED
					</span>
				)}
			</div>
			{program.advice && <p className="sw-drawer-prose">{program.advice}</p>}
			{(program.docs_url || program.sources.length > 0) && (
				<div className="sw-drawer-links">
					{program.docs_url && (
						<a href={program.docs_url} target="_blank" rel="noreferrer">
							documentation ↗
						</a>
					)}
					{program.sources.map((s, i) => (
						<a key={s} href={s} target="_blank" rel="noreferrer">
							source {program.sources.length > 1 ? i + 1 : ''}↗
						</a>
					))}
				</div>
			)}
		</Section>
	);
}

// Why this identity carries the label it does. Only *transitions* are stored, so
// an empty trail is the common healthy case and has to read as one rather than
// as missing data.
function Provenance({ detail, hour12 }: { detail: IdentityDetail; hour12: boolean }) {
	const { audit } = detail;

	return (
		<Section title="PROVENANCE">
			{audit.length === 0 ? (
				<p className="sw-drawer-prose sw-drawer-empty">
					No re-attributions recorded — this identity has carried the same verdict since it was first seen.
				</p>
			) : (
				<ol className="sw-drawer-audit">
					{audit.map(a => (
						<li key={`${a.at}-${a.kb_fingerprint}`}>
							<div className="sw-drawer-audit-head">
								<span className="sw-mono">{a.old_cause ?? 'unrecognised'}</span>
								<span className="sw-drawer-arrow">→</span>
								<span className="sw-mono">{a.new_cause ?? 'unrecognised'}</span>
							</div>
							<div className="sw-drawer-audit-meta">
								{fmtDatetime(a.at, hour12)}
								{a.trigger && ` · ${a.trigger}`}
								{a.matched_signature !== null && ` · signature #${a.matched_signature}`}
								{a.rows_affected > 0 && ` · ${a.rows_affected.toLocaleString()} rows`}
							</div>
							{a.candidates.length > 1 && (
								<div className="sw-drawer-audit-meta">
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

function Activity({ detail, hour12 }: { detail: IdentityDetail; hour12: boolean }) {
	const { activity } = detail;
	return (
		<Section title="ACTIVITY">
			<div className="sw-drawer-stats">
				<div>
					<b>{activity.sessions.toLocaleString()}</b>
					<span>sessions</span>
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
			{/* Totals are over all retained history, not the caller's timeline
			    window — the panel opens from three places with three windows, and a
			    figure that silently meant "the last 24h" would invite the wrong
			    conclusion. Said out loud so the numbers can be trusted. */}
			<div className="sw-drawer-field-note">across all retained history</div>
			<Field label="first activity">
				{activity.firstActivityAt === null ? EMPTY : fmtDatetime(activity.firstActivityAt, hour12)}
			</Field>
			<Field label="last activity">
				{activity.lastActivityAt === null ? EMPTY : fmtDatetime(activity.lastActivityAt, hour12)}
			</Field>
		</Section>
	);
}

// The clicked run's own figures. The panel opens here rather than on the
// all-time totals below it: a bar on the timeline is a question about *that*
// spin-up, and answering it with a lifetime aggregate was the wrong scale.
// Every figure comes off the bar the click carried, so this costs no request.
function EventActivity({
	session,
	activity,
	hour12,
	onShowAllTime,
}: {
	session: SessionSpan;
	activity: IdentityActivity | null;
	hour12: boolean;
	onShowAllTime: () => void;
}) {
	const end = session.endedAt ?? Date.now();
	return (
		<Section title={session.count > 1 ? `THIS BAR · ${session.count} RUNS` : 'THIS RUN'}>
			<div className="sw-drawer-stats" data-testid="event-stats">
				<div>
					<b>{fmtDur(Math.max(0, end - session.startedAt))}</b>
					<span>{session.endedAt === null ? 'elapsed' : 'duration'}</span>
				</div>
				<div>
					<b>{fmtDur(session.activeSeconds * 1000)}</b>
					<span>active</span>
				</div>
				<div>
					<b>{session.readCount.toLocaleString()}</b>
					<span>read events</span>
					{activity && <span className="sw-drawer-stat-sub">of {activity.reads.toLocaleString()} all-time</span>}
				</div>
				<div>
					<b>{session.writeCount.toLocaleString()}</b>
					<span>write events</span>
					{activity && <span className="sw-drawer-stat-sub">of {activity.writes.toLocaleString()} all-time</span>}
				</div>
			</div>
			{session.count > 1 && (
				<div className="sw-drawer-field-note">
					Runs too close together to draw apart are merged into one bar; these figures cover all {session.count}. Zoom
					in to separate them.
				</div>
			)}
			<Field label="started">{fmtDatetime(Math.floor(session.startedAt / 1000), hour12)}</Field>
			<Field label="ended">
				{session.endedAt === null ? (
					<span style={{ color: 'var(--ok)' }}>still running</span>
				) : (
					fmtDatetime(Math.floor(session.endedAt / 1000), hour12)
				)}
			</Field>
			<Field label="pool" mono>
				{session.pool}
			</Field>
			<Field label="dataset" mono>
				{session.dataset ?? EMPTY}
			</Field>
			<Field label="woke disk">
				{session.wokeDisk ? (
					<span data-testid="event-woke" style={{ color: 'var(--tier-wake)', fontWeight: 600 }}>
						yes — this run spun the pool up
					</span>
				) : (
					<span style={{ color: 'var(--fg-3)' }}>no</span>
				)}
			</Field>
			<button type="button" className="sw-drawer-switch" onClick={onShowAllTime} data-testid="show-all-time">
				All-time activity for this process
				{activity && (
					<span>
						{' '}
						· {activity.sessions.toLocaleString()} run{activity.sessions === 1 ? '' : 's'} recorded
					</span>
				)}
				<span aria-hidden> →</span>
			</button>
		</Section>
	);
}

function Body({
	detail,
	siblingCount,
	hour12,
	session,
	view,
	setView,
}: {
	detail: IdentityDetail;
	siblingCount: number;
	hour12: boolean;
	session: SessionSpan | null;
	view: DetailView;
	setView: (v: DetailView) => void;
}) {
	const i = detail.identity;
	return (
		<>
			{/* A Wake Causes row groups by process *name*, which several identities
			    can share. Rather than present one command line as though it described
			    the whole group, the panel says which one it is showing. */}
			{siblingCount > 1 && (
				<div className="sw-drawer-note" data-testid="identity-sibling-note">
					Showing the busiest of <b>{siblingCount}</b> identities running under this name.
				</div>
			)}

			{session && view === 'event' && (
				<EventActivity
					session={session}
					activity={detail.activity}
					hour12={hour12}
					onShowAllTime={() => setView('all')}
				/>
			)}

			{session && view === 'all' && (
				<button type="button" className="sw-drawer-back" onClick={() => setView('event')} data-testid="show-event">
					<span aria-hidden>← </span>Back to the run you clicked
				</button>
			)}

			<Recognition detail={detail} />

			<Section title="FACTS">
				<div className="sw-drawer-field sw-drawer-field--stack">
					<span className="sw-drawer-field-label">command line</span>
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
					    full value on hover — the panel is detailed, not unreadable. */}
					{i.container_id ? <span title={i.container_id}>{i.container_id.slice(0, 12)}</span> : EMPTY}
				</Field>
				<Field label="runtime" mono>
					{orDash(i.runtime)}
				</Field>
				<div className="sw-drawer-field sw-drawer-field--stack">
					<span className="sw-drawer-field-label">sample path</span>
					<span className="sw-drawer-field-value sw-mono sw-drawer-path">{orDash(i.sample_path)}</span>
				</div>
				<Field label="pools" mono>
					{detail.activity.pools.length > 0 ? detail.activity.pools.join(', ') : EMPTY}
				</Field>
				<Field label="first seen">{fmtDatetime(i.first_seen, hour12)}</Field>
				<Field label="last seen">{fmtDatetime(i.last_seen, hour12)}</Field>
			</Section>

			{view === 'all' && (
				<>
					<Activity detail={detail} hour12={hour12} />
					<Provenance detail={detail} hour12={hour12} />
				</>
			)}
		</>
	);
}

// The maintenance variant (#210). No Recognition section — there is nothing to
// recognise — and no Provenance, since a span is never re-attributed. What is
// left is what a reader actually wants: which pool, which operation, when, and
// for how long.
function MaintenanceBody({ sel, hour12 }: { sel: MaintenanceSelection; hour12: boolean }) {
	const running = sel.endedAt === null;
	const end = sel.endedAt ?? Date.now();
	return (
		<>
			<div className="sw-drawer-note" data-testid="maintenance-note">
				ZFS maintenance runs inside the kernel: it has no process, no command line and touches no files, so it cannot be
				attributed the way an application can. What is known is when it ran.
			</div>
			<Section title="FACTS">
				<Field label="operation" mono>
					{maintenanceLabel(sel.operation)}
				</Field>
				<Field label="pool" mono>
					{sel.pool}
				</Field>
				<Field label="started">{fmtDatetime(Math.floor(sel.startedAt / 1000), hour12)}</Field>
				<Field label="ended">
					{running ? (
						<span style={{ color: 'var(--ok)' }}>still running</span>
					) : (
						fmtDatetime(Math.floor(end / 1000), hour12)
					)}
				</Field>
				<Field label="duration" mono>
					{fmtDur(Math.max(0, end - sel.startedAt))}
				</Field>
				{/* The one attribution a maintenance run can carry. `causes/zfs.ts`
				    already judged it the primary cause of a wake it overlapped, so
				    this says the same thing the orange rim on the bar does. */}
				<Field label="woke disk">
					{sel.wokeDisk ? (
						<span data-testid="maintenance-woke" style={{ color: 'var(--tier-wake)', fontWeight: 600 }}>
							yes — this run spun the pool up
						</span>
					) : (
						<span style={{ color: 'var(--fg-3)' }}>no</span>
					)}
				</Field>
			</Section>
		</>
	);
}

export function IdentityPanel() {
	const selection = useStore(selectSelectedDetail);
	const closeIdentity = useStore(s => s.closeIdentity);
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<IdentityDetail | null>(null);
	const view = useStore(s => s.detailView);
	const setView = useStore(s => s.setDetailView);
	const [failed, setFailed] = useState(false);
	const panelRef = useRef<HTMLElement>(null);
	// Where focus was when the panel opened, so dismissing puts it back on the
	// row or pill that opened it rather than dropping it at the top of the page.
	const returnFocusTo = useRef<HTMLElement | null>(null);

	const open = selection !== null;
	const id = selection?.kind === 'identity' ? selection.id : null;
	const maintenance = selection?.kind === 'maintenance' ? selection : null;
	const session = (selection?.kind === 'identity' ? selection.session : null) ?? null;

	// Each open picks its own starting view: a bar click leads with that run, and
	// anything else has none to lead with. Keyed on the selection so re-opening
	// the same identity from a bar returns to the run view rather than wherever
	// the last visit left it.
	// Escape closes, matching every other dismissible surface in the app. Bound
	// only while open so a closed panel costs nothing.
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') closeIdentity();
		};
		document.addEventListener('keydown', onKey);
		return () => document.removeEventListener('keydown', onKey);
	}, [open, closeIdentity]);

	// Move focus into the panel on open and restore it on close. Deliberately not
	// a focus *trap*: on a desktop this is a side sheet with the page still live
	// beside it, so tabbing out of it is correct behaviour rather than an escape
	// to be caught — which is the same reason it does not claim `aria-modal`.
	useEffect(() => {
		if (!open) return;
		const panel = panelRef.current;
		returnFocusTo.current = document.activeElement as HTMLElement | null;
		panel?.focus();
		return () => {
			// Only reclaim focus if it is still inside the panel; if something else
			// took it in the meantime, stealing it back would be the ruder move.
			if (panel?.contains(document.activeElement)) returnFocusTo.current?.focus?.();
		};
	}, [open]);

	useEffect(() => {
		if (id === null) return;
		let live = true;
		setDetail(null);
		setFailed(false);
		api.getIdentity(id).then(
			d => {
				if (live) setDetail(d);
			},
			() => {
				if (live) setFailed(true);
			},
		);
		return () => {
			live = false;
		};
	}, [id]);

	const title = maintenance
		? `ZFS ${maintenanceLabel(maintenance.operation)}`
		: detail?.identity.process || detail?.identity.raw_process || 'Process';
	// The captured comm is only worth a subtitle when the knowledge base renamed
	// the identity — "smbd (smbd)" helps nobody.
	const comm = maintenance
		? maintenance.pool
		: detail && detail.identity.raw_process && detail.identity.raw_process !== detail.identity.process
			? detail.identity.raw_process
			: null;

	return (
		<>
			<div className="sw-drawer-scrim" hidden={!open} onClick={closeIdentity} />
			<aside
				ref={panelRef}
				className={'sw-drawer' + (open ? ' is-open' : '')}
				data-testid="identity-panel"
				role="dialog"
				aria-label={maintenance ? 'Maintenance detail' : 'Process detail'}
				aria-hidden={!open}
				// Focusable as a target for the open, not as a tab stop of its own.
				tabIndex={-1}
			>
				<header className="sw-drawer-head">
					<div className="sw-drawer-title">
						<div className="sw-drawer-name-row">
							<span className="sw-drawer-name sw-mono">{open ? title : ''}</span>
							{/* Which numbers are on screen, said next to the name: the two views
							    carry the same fields at different scales, and a reader who
							    arrived by Back has not just chosen one. */}
							{open && !maintenance && (
								<span
									className={'sw-drawer-scope' + (view === 'event' ? ' sw-drawer-scope--event' : '')}
									data-testid="detail-scope"
								>
									{view === 'event' ? 'THIS RUN' : 'ALL TIME'}
								</span>
							)}
						</div>
						{comm && (
							<span className="sw-drawer-comm sw-mono" data-testid="identity-comm">
								{comm}
							</span>
						)}
					</div>
					<button type="button" className="sw-drawer-close" onClick={closeIdentity} aria-label="Close">
						×
					</button>
				</header>

				<div className="sw-drawer-body">
					{!open ? null : maintenance ? (
						<MaintenanceBody sel={maintenance} hour12={hour12} />
					) : failed ? (
						<p className="sw-drawer-prose sw-drawer-empty">Could not load this process.</p>
					) : detail === null ? (
						<p className="sw-drawer-prose sw-drawer-empty">Loading…</p>
					) : (
						<Body
							detail={detail}
							siblingCount={selection.kind === 'identity' ? selection.siblingCount : 1}
							hour12={hour12}
							session={session}
							view={view}
							setView={setView}
						/>
					)}
				</div>
			</aside>
		</>
	);
}
