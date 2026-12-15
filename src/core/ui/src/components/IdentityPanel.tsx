import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type IdentityDetail } from '../api';
import { useStore, selectSelectedDetail } from '../store';
import type { CauseSelection, MaintenanceSelection } from '../store/identitySlice';
import type { SessionSpan } from './timeline/lib/processSelection';
import { useTimeFormat, fmtDatetime } from '../hooks/useTimeFormat';
import { maintenanceLabel, zfsCauseName } from '@spinwatch/shared';
import { fmtDur } from './timeline/lib/format';
import {
	CALL_LABEL,
	CommandLine,
	ContainerFields,
	EMPTY,
	Field,
	inContainer,
	Recognition,
	Section,
} from './identity/sections';
import { causePath, processPath } from './identity/route';
import { CAUSE_EXPLANATION, CauseGuidance, useCauseGuidance } from './identity/CauseSections';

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

// The run behind the bar that was clicked, and the whole of the panel's
// numbers; everything cumulative is on the process page.
function SelectedEvent({ session, hour12 }: { session: SessionSpan; hour12: boolean }) {
	const end = session.endedAt ?? Date.now();
	const evidence = session.wakeEvidence ?? [];
	const likely = evidence.some(e => e.likely);
	const mixed = likely && evidence.some(e => !e.likely);
	const routes = [...new Set(evidence.map(e => e.via))];
	return (
		<Section title={session.count > 1 ? `THIS BAR · ${session.count} EVENTS` : 'THIS EVENT'}>
			<div className="sw-detail-stats" data-testid="event-stats">
				<div>
					<b>{fmtDur(Math.max(0, end - session.startedAt))}</b>
					<span>{session.endedAt === null ? 'elapsed' : 'duration'}</span>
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
				{session.missCount > 0 && (
					<div>
						<b>{session.missCount.toLocaleString()}</b>
						<span>read misses</span>
					</div>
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
						{mixed ? 'confirmed and likely wakes' : likely ? 'likely' : 'yes'}
						{routes.length > 0 && ` · via ${routes.join(', ')}`}
					</span>
				) : (
					<span style={{ color: 'var(--fg-3)' }}>no</span>
				)}
			</Field>
			{evidence.map(({ detail, confidence, likely, via }, index) => (
				<Field key={index} label={mixed ? (likely ? 'likely' : 'confirmed') : 'evidence'}>
					{detail ?? via}
					{confidence !== 'unknown' && ` · ${confidence} confidence`}
				</Field>
			))}
		</Section>
	);
}

function Body({ detail, hour12, session }: { detail: IdentityDetail; hour12: boolean; session: SessionSpan | null }) {
	return (
		<>
			{session && <SelectedEvent session={session} hour12={hour12} />}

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
	const unresolved = sel.contextOnly || (sel.possibleCause && sel.source !== 'txg');
	return (
		<>
			<div className="sw-detail-note" data-testid="cause-note">
				{unresolved
					? 'Cause unresolved. The activity below was observed near the wake.'
					: CAUSE_EXPLANATION[sel.source]}
			</div>
			<Section title={sel.count > 1 ? `THIS BAR · ${sel.count} WAKES` : 'THIS WAKE'}>
				{sel.possibleCause && (
					<>
						<Field label="possible cause" mono>
							{sel.possibleCause.schedule_only ? (
								sel.possibleCause.name
							) : (
								<Link className="sw-linkish" to={causePath(sel.possibleCause.source, sel.possibleCause.name)}>
									{sel.possibleCause.name}
								</Link>
							)}
						</Field>
						<Field label="basis">{sel.possibleCause.detail}</Field>
						<Field label="strength" mono>
							{sel.possibleCause.confidence}
						</Field>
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
				{sel.confidence && !unresolved && (
					<Field label="confidence" mono>
						{sel.confidence}
					</Field>
				)}
				<Field label={unresolved ? 'wake observed' : 'woke disk'}>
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

	const open = selection !== null;
	const id = selection?.kind === 'identity' ? selection.id : null;
	const maintenance = selection?.kind === 'maintenance' ? selection : null;
	const cause = selection?.kind === 'cause' ? selection : null;
	const session = (selection?.kind === 'identity' ? selection.session : null) ?? null;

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
		: cause
			? cause.name
			: detail?.identity.process || detail?.identity.raw_process || 'Process';
	// The captured comm is only worth a subtitle when the knowledge base renamed
	// the identity — "smbd (smbd)" helps nobody.
	// Null while the identity is loading, since the page is keyed on it.
	const detailPath = maintenance
		? causePath('zfs', zfsCauseName(maintenance.operation))
		: cause
			? causePath(cause.source, cause.name)
			: detail
				? processPath(detail.identity.id)
				: null;

	const comm = maintenance
		? maintenance.pool
		: cause
			? cause.pool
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
					{!open ? null : maintenance ? (
						<MaintenanceBody sel={maintenance} hour12={hour12} />
					) : cause ? (
						<CauseBody sel={cause} hour12={hour12} />
					) : failed ? (
						<p className="sw-detail-prose sw-detail-empty">Could not load this process.</p>
					) : detail === null ? (
						<p className="sw-detail-prose sw-detail-empty">Loading…</p>
					) : (
						<Body detail={detail} hour12={hour12} session={session} />
					)}
				</div>
			</aside>
		</>
	);
}
