import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type IdentityDetail, type KbGuidance } from '../api';
import { useStore, selectSelectedDetail } from '../store';
import type { CauseSelection, GroupSelection, MaintenanceSelection } from '../store/identitySlice';
import type { SessionSpan } from './timeline/lib/processSelection';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { maintenanceLabel, zfsCauseName } from '@spinwatch/shared';
import { fmtDur } from './timeline/lib/format';
import { wakeDetail } from './wakeDetail';
import {
	CALL_LABEL,
	CommandLine,
	ContainerFields,
	EMPTY,
	Field,
	GuidanceBlock,
	inContainer,
	Recognition,
	Section,
} from './identity/sections';
import { causePath, processGroupPath, processPath } from './identity/route';
import { toTimelineBar } from '../store/timelineSlice';
import { CORRECTION_SLACK_MS, useWakeCorrections } from '../hooks/useWakeCorrections';
import { correctedSelection, correctionTouches, selectionSpan, wakeIds } from './timeline/lib/correctSelection';
import { CAUSE_EXPLANATION, CauseGuidance, useCauseGuidance } from './identity/CauseSections';

// Re-reads the selected event when a live correction touches it. The returned revision advances with it.
function useSelectionCorrections(): number {
	const { revision, wakes } = useWakeCorrections(wake => correctionTouches(useStore.getState().selectedDetail, wake));
	useEffect(() => {
		// Checked again: the reader may have opened something else during the debounce.
		const selection = useStore.getState().selectedDetail;
		const span = selectionSpan(selection);
		if (!selection || !span || !wakes.some(w => correctionTouches(selection, w))) return;
		const ctrl = new AbortController();
		const from = Math.floor((span.from - CORRECTION_SLACK_MS) / 1000);
		const to = Math.ceil((span.to + CORRECTION_SLACK_MS) / 1000);
		api.getActivity({ pool: span.pool, from, to }, ctrl.signal).then(
			items => {
				if (ctrl.signal.aborted) return;
				useStore.getState().correctDetail(selection, correctedSelection(selection, items.map(toTimelineBar)));
			},
			() => {
				// An exact correction invalidates the old evidence even if its replacement could not load.
				if (!ctrl.signal.aborted && wakes.some(w => wakeIds(selection).includes(w.id))) {
					useStore.getState().correctDetail(selection, { ...selection, superseded: true });
				}
			},
		);
		return () => ctrl.abort();
	}, [wakes]);
	// A wake can still settle after the session closes.
	useEffect(
		() =>
			useStore.subscribe((s, prev) => {
				const selection = s.selectedDetail;
				if (
					s.activityByPool === prev.activityByPool ||
					(selection?.kind !== 'identity' && selection?.kind !== 'group') ||
					(!selection.session?.open && !selection.session?.wakePending)
				)
					return;
				const next = correctedSelection(selection, s.activityByPool[selection.session.pool] ?? []);
				// A session outside the loaded window is missing, not superseded.
				if (!next.superseded) s.correctDetail(selection, next);
			}),
		[],
	);
	return revision;
}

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

function powerSessionId(session: SessionSpan | null) {
	return session && !session.wokeDisk && !session.wakePending && !session.open && session.count === 1
		? session.sessionId
		: undefined;
}

function wakeReason(session: SessionSpan, power: IdentityDetail['session_power']) {
	if (!session.wokeDisk) {
		if (power?.state === 'already_awake') return 'The drives were already awake.';
		if (power?.state === 'no_disk_reads')
			return 'The drives stayed asleep. No disk reads or ZFS cache (ARC) misses were recorded.';
		return 'No wake attributed to this activity.';
	}
	const evidence = session.wakeEvidence ?? [];
	const read = evidence.some(e => e.via === 'read');
	const writes = evidence.filter(e => e.via === 'write');
	if (read && writes.length) return 'Both reads and writes caused wakes.';
	if (read) return 'A read missed the ZFS cache (ARC).';
	if (writes.some(e => !e.likely)) return 'ZFS flushed this process’s writes.';
	if (writes.length) return 'The write matched the timing of a ZFS flush.';
	return 'No further details recorded.';
}

// The run behind the bar that was clicked. Cumulative totals belong on the process page.
function SelectedEvent({
	session,
	hour12,
	power,
}: {
	session: SessionSpan;
	hour12: boolean;
	power: IdentityDetail['session_power'];
}) {
	const evidence = session.wakeEvidence ?? [];
	const unresolved = !session.wokeDisk && (session.open || !!session.wakePending);
	return (
		<Section title={session.count > 1 ? `${session.count} EVENTS` : 'THIS EVENT'}>
			<div className="sw-detail-stats" data-testid="event-stats">
				<div>
					<b>{fmtDur(Math.max(0, session.endedAt - session.startedAt))}</b>
					<span>duration</span>
				</div>
				<div>
					<b>{fmtDur(session.activeSeconds * 1000)}</b>
					<span>{session.count > 1 ? 'cumulative active' : 'active'}</span>
				</div>
				{session.countUnit && (
					<>
						{session.readsCounted && (
							<div>
								<b>{session.readCount.toLocaleString()}</b>
								<span>{CALL_LABEL.read}</span>
							</div>
						)}
						<div>
							<b>{session.writeCount.toLocaleString()}</b>
							<span>{CALL_LABEL.write}</span>
						</div>
					</>
				)}
				{session.commitCount > 0 && (
					<div>
						<b>{session.commitCount.toLocaleString()}</b>
						<span>TXG commits</span>
					</div>
				)}
			</div>
			{session.count > 1 && (
				<div className="sw-detail-field-note">
					Events too close together to draw apart are merged into one bar; these figures cover all {session.count}. Zoom
					in to separate them. Active time is summed across events; simultaneous activity on different datasets counts
					once per dataset.
				</div>
			)}
			<Field label="started">{fmtDatetime(Math.floor(session.startedAt / 1000), hour12)}</Field>
			<Field label={session.open ? 'last activity' : 'ended'}>
				{fmtDatetime(Math.floor(session.endedAt / 1000), hour12)}
			</Field>
			<Field label="pool" mono>
				{session.pool}
			</Field>
			<Field label="dataset" mono>
				{session.dataset ?? EMPTY}
			</Field>
			<Field label="woke disk">
				<span
					data-testid="event-woke"
					style={session.wokeDisk ? { color: 'var(--tier-wake)', fontWeight: 600 } : undefined}
				>
					{session.wokeDisk ? 'Yes' : unresolved ? 'Resolving…' : 'No'}
				</span>
			</Field>
			{!unresolved && (
				<Field label="reason">
					<span
						data-testid="event-reason"
						title={
							session.missCount > 0 && session.readsCounted
								? `ARC misses at wake: ${session.missCount.toLocaleString()}`
								: undefined
						}
					>
						{wakeReason(session, power)}
					</span>
				</Field>
			)}
			{session.missCount > 0 && !session.readsCounted && (
				<Field label="ARC misses">{session.missCount.toLocaleString()}</Field>
			)}
			{evidence.map(
				({ detail, via }, index) =>
					session.count === 1 &&
					detail && (
						<Field key={index} label={via}>
							{wakeDetail(detail)}
						</Field>
					),
			)}
		</Section>
	);
}

function Body({ detail, hour12, session }: { detail: IdentityDetail; hour12: boolean; session: SessionSpan | null }) {
	return (
		<>
			{session && (
				<SelectedEvent
					session={session}
					hour12={hour12}
					power={
						detail.session_power && detail.session_power.id === powerSessionId(session)
							? detail.session_power
							: undefined
					}
				/>
			)}

			{session?.scheduled && <CauseGuidance scheduled={session.scheduled} guidance={null} />}
			<Recognition detail={detail} hideUnrecognised />

			<Section title="FACTS">
				<div className="sw-detail-field sw-detail-field--stack">
					<span className="sw-detail-field-label">first command line seen</span>
					<CommandLine value={detail.identity.command_line} parent={detail.identity.parent_process} />
				</div>
				{inContainer(detail.identity) && (
					<ContainerFields identity={detail.identity} showId={!detail.identity.container_name} />
				)}
			</Section>
		</>
	);
}

// The maintenance variant (#210). No Recognition section — there is nothing to
// recognise, so guidance comes by static id (#182) — and no Provenance, since a
// span is never re-attributed. What is left is what a reader actually wants:
// which pool, which operation, when, and for how long.
function MaintenanceBody({ sel, hour12 }: { sel: MaintenanceSelection; hour12: boolean }) {
	const guidance = useCauseGuidance('zfs', zfsCauseName(sel.operation));
	const running = sel.endedAt === null;
	const end = sel.endedAt ?? Date.now();
	return (
		<>
			<div className="sw-detail-note" data-testid="maintenance-note">
				ZFS maintenance runs inside the kernel, so it has no process or files to show.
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
							yes
						</span>
					) : (
						<span style={{ color: 'var(--fg-3)' }}>no</span>
					)}
				</Field>
			</Section>

			<CauseGuidance guidance={guidance} scheduled={sel.scheduled} heading="GUIDANCE" />
		</>
	);
}

// A wake cause with no process: what the bar knows.
function CauseBody({ sel, hour12 }: { sel: CauseSelection; hour12: boolean }) {
	const guidance = useCauseGuidance(sel.source, sel.name);
	const contextOnly = sel.contextOnly || (sel.possibleCause && sel.source !== 'txg');
	return (
		<>
			<div className="sw-detail-note" data-testid="cause-note">
				{CAUSE_EXPLANATION[sel.source]}
			</div>
			<Section title={sel.count > 1 ? `${sel.count} WAKES` : 'THIS WAKE'}>
				{sel.possibleCause && (
					<>
						<Field label={sel.possibleCause.schedule_only ? 'scheduled' : 'activity'} mono>
							{sel.possibleCause.schedule_only ? (
								sel.possibleCause.name
							) : (
								<Link className="sw-linkish" to={causePath(sel.possibleCause.source, sel.possibleCause.name)}>
									{sel.possibleCause.name}
								</Link>
							)}
						</Field>
						<Field label="basis">{sel.possibleCause.detail}</Field>
					</>
				)}
				{sel.detail && (
					<Field label="detail" mono>
						{sel.detail}
					</Field>
				)}
				<Field label="pool" mono>
					{sel.pool}
				</Field>
				<Field label="first seen">{fmtDatetime(Math.floor(sel.startedAt / 1000), hour12)}</Field>
				{sel.endedAt !== null && sel.endedAt !== sel.startedAt && (
					<Field label="last seen">{fmtDatetime(Math.floor(sel.endedAt / 1000), hour12)}</Field>
				)}
				<Field label={contextOnly ? 'wake observed' : 'woke disk'}>
					<span data-testid="cause-woke" style={{ color: 'var(--tier-wake)', fontWeight: 600 }}>
						yes
					</span>
				</Field>
			</Section>
			{sel.count > 1 && (
				<div className="sw-detail-field-note">
					Wakes too close together to draw apart are merged into one bar. Zoom in to separate them.
				</div>
			)}
			<CauseGuidance guidance={guidance} scheduled={sel.scheduled} heading="GUIDANCE" />
		</>
	);
}

// Null until read, and when no identity has the name now: a session keeps the name it was recorded under.
function useGroupPrograms(name: string | null): KbGuidance[] | null {
	const [programs, setPrograms] = useState<KbGuidance[] | null>(null);
	useEffect(() => {
		if (name === null) return;
		let live = true;
		setPrograms(null);
		api.getProcessGroup(name).then(
			d => live && setPrograms(d.programs),
			() => {
				// The event stands without it.
			},
		);
		return () => {
			live = false;
		};
	}, [name]);
	return programs;
}

// Several identities under one name: the bar's figures, and what the name is known to be.
function GroupBody({ sel, programs, hour12 }: { sel: GroupSelection; programs: KbGuidance[] | null; hour12: boolean }) {
	return (
		<>
			<SelectedEvent session={sel.session} hour12={hour12} power={undefined} />
			{programs && programs.length > 0 && (
				<Section title="RECOGNITION">
					{programs.map(p => (
						<GuidanceBlock key={p.id} guidance={p} />
					))}
				</Section>
			)}
		</>
	);
}

export function IdentityPanel() {
	const selection = useStore(selectSelectedDetail);
	const closeIdentity = useStore(s => s.closeIdentity);
	const { hour12 } = useTimeFormat();
	const [detail, setDetail] = useState<IdentityDetail | null>(null);
	const [failed, setFailed] = useState(false);
	const panelRef = useRef<HTMLElement>(null);
	// Where focus was when the panel opened, so dismissing puts it back on the
	// row or pill that opened it rather than dropping it at the top of the page.
	const returnFocusTo = useRef<HTMLElement | null>(null);

	const revision = useSelectionCorrections();

	const open = selection !== null;
	const superseded = !!selection?.superseded;
	const shown = superseded ? null : selection;
	const id = shown?.kind === 'identity' ? shown.id : null;
	const maintenance = shown?.kind === 'maintenance' ? shown : null;
	const cause = shown?.kind === 'cause' ? shown : null;
	const group = shown?.kind === 'group' ? shown : null;
	const groupPrograms = useGroupPrograms(group?.name ?? null);
	const session = (shown?.kind === 'identity' ? shown.session : null) ?? null;

	const sessionId = powerSessionId(session);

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
		// The same process re-read keeps its content, so a correction does not move the reader.
		setDetail(prev => (prev?.identity.id === id ? prev : null));
		setFailed(false);
		const request = sessionId ? api.getIdentity(id, sessionId) : api.getIdentity(id);
		request.then(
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
	}, [id, sessionId, revision]);

	const title = superseded
		? 'Cause updated'
		: maintenance
			? `ZFS ${maintenanceLabel(maintenance.operation)}`
			: cause
				? cause.name
				: group
					? group.name
					: detail?.identity.process || detail?.identity.raw_process || 'Process';
	// The captured comm is only worth a subtitle when the knowledge base renamed
	// the identity — "smbd (smbd)" helps nobody.
	// Null while the identity is loading, since the page is keyed on it.
	const detailPath = superseded
		? null
		: maintenance
			? causePath('zfs', zfsCauseName(maintenance.operation))
			: cause
				? causePath(cause.source, cause.name)
				: group
					? groupPrograms && processGroupPath(group.name)
					: detail
						? processPath(detail.identity.id)
						: null;

	const comm = superseded
		? null
		: maintenance
			? maintenance.pool
			: cause
				? cause.pool
				: !group && detail && detail.identity.raw_process && detail.identity.raw_process !== detail.identity.process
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
				aria-label={maintenance ? 'Maintenance detail' : cause ? 'Cause detail' : 'Process detail'}
				aria-hidden={!open}
				// Focusable as a target for the open, not as a tab stop of its own.
				tabIndex={-1}
			>
				<header className="sw-drawer-head">
					<div className="sw-drawer-title">
						<div className="sw-drawer-name-row">
							{open && detailPath ? (
								<Link
									to={detailPath}
									className="sw-drawer-name sw-mono sw-drawer-name--link"
									data-testid="detail-name-link"
								>
									{title}
								</Link>
							) : (
								<span className="sw-drawer-name sw-mono">{open ? title : ''}</span>
							)}
							{/* Which scale the numbers are on. */}
							{open && (
								<span className="sw-detail-scope sw-detail-scope--event" data-testid="detail-scope">
									EVENT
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
					{!open ? null : superseded ? (
						<p className="sw-detail-prose" data-testid="detail-superseded">
							This wake has changed. Select it again on the timeline to see the latest details.
						</p>
					) : maintenance ? (
						<MaintenanceBody sel={maintenance} hour12={hour12} />
					) : cause ? (
						<CauseBody sel={cause} hour12={hour12} />
					) : group ? (
						<GroupBody sel={group} programs={groupPrograms} hour12={hour12} />
					) : detail === null ? (
						<p className="sw-detail-prose sw-detail-empty">{failed ? 'Could not load this process.' : 'Loading…'}</p>
					) : (
						<Body detail={detail} hour12={hour12} session={session} />
					)}
				</div>
			</aside>
		</>
	);
}
