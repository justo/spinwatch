import { type KeyboardEvent, type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DriveProfile, PowerMgmt, ProfileState } from '@spinwatch/shared';
import { useEscape } from './hooks/useEscape';

const POWER_MGMT_LABEL: Record<PowerMgmt, string> = {
	epc: 'EPC',
	apm: 'APM',
	both: 'EPC + APM',
	unknown: 'unknown',
};

const TIER_LABEL: Record<ProfileState['tier'], { text: string; color: string }> = {
	spinning: { text: 'spinning', color: 'var(--accent)' },
	low_power: { text: 'low power', color: 'var(--fg-1)' },
	sleep: { text: 'asleep', color: 'var(--fg-2)' },
	unreadable: { text: 'unreadable', color: 'var(--fg-3)' },
	unsupported: { text: 'unsupported', color: 'var(--fg-3)' },
};

const SOURCE_LABEL: Record<ProfileState['source'], string> = {
	researched: '',
	base: 'unverified default',
	fallback: 'unverified default',
	probe: 'not a power level',
	unrecognised: 'unrecognised reading',
};

const POPOVER_WIDTH = 360;
const MIN_ROOM_BELOW = 320;

type Placement = { left: number; maxHeight: number; top?: number; bottom?: number };

function place(r: DOMRect): Placement {
	const left = Math.max(8, Math.min(r.left, window.innerWidth - POPOVER_WIDTH - 8));
	const below = window.innerHeight - r.bottom - 12;
	const above = r.top - 12;
	if (below >= MIN_ROOM_BELOW || below >= above) return { left, top: r.bottom + 4, maxHeight: below };
	return { left, bottom: window.innerHeight - r.top + 4, maxHeight: above };
}

// The portal is still a React child of the timeline surface, whose React
// pointer handlers would otherwise track the crosshair under the popover.
const stop = (e: SyntheticEvent) => e.stopPropagation();

function entryKind(p: DriveProfile): string {
	if (p.generic) return 'no match · generic fallback';
	if (p.researched) return 'model-specific entry';
	return 'smartmontools entry · unverified defaults';
}

export function profileSummary(p: DriveProfile, model: string | null, currentState?: string | null): string {
	const lines = [
		`model: ${model ?? '—'}`,
		`hdddb entry: ${p.name} (${entryKind(p)})`,
		`match: ${p.match}`,
		`power management: ${POWER_MGMT_LABEL[p.power_mgmt]}`,
	];
	if (currentState) lines.push(`current reading: ${currentState}`);
	if (p.variant?.rpm) lines.push(`rpm: ${p.variant.rpm}`);
	for (const s of p.states) {
		const w = p.variant?.wattage?.[s.state];
		lines.push(`  ${s.state} → ${s.tier} [${s.source}]${w !== undefined ? ` ${w} W` : ''}`);
	}
	if (p.notes) lines.push(`notes: ${p.notes}`);
	return lines.join('\n');
}

function InfoIcon() {
	return (
		<svg
			width={11}
			height={11}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={2.2}
			strokeLinecap="round"
			aria-hidden
			focusable="false"
		>
			<circle cx="12" cy="12" r="10" />
			<line x1="12" y1="16" x2="12" y2="11" />
			<line x1="12" y1="8" x2="12.01" y2="8" />
		</svg>
	);
}

const sectionLabel = { fontSize: 9, color: 'var(--fg-3)', letterSpacing: '0.08em', marginBottom: 4 } as const;

export function DriveProfileButton({
	profile,
	model,
	currentState,
}: {
	profile: DriveProfile;
	model: string | null;
	currentState: string | null;
}) {
	const [open, setOpen] = useState(false);
	const [pos, setPos] = useState<Placement | null>(null);
	const [copied, setCopied] = useState(false);
	const [showText, setShowText] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	const dialog = useRef<HTMLDivElement>(null);

	const close = () => {
		setOpen(false);
		btn.current?.focus();
	};
	useEscape(open, close);

	// Portalled and fixed: the disk rows sit inside the timeline's clipped surface.
	useLayoutEffect(() => {
		if (!open) return;
		const update = () => {
			if (btn.current) setPos(place(btn.current.getBoundingClientRect()));
		};
		update();
		window.addEventListener('resize', update);
		window.addEventListener('scroll', update, true);
		return () => {
			window.removeEventListener('resize', update);
			window.removeEventListener('scroll', update, true);
		};
	}, [open]);

	// Focus leaves the surface, or its keydown listener pans the timeline behind the dialog.
	const placed = pos !== null;
	useEffect(() => {
		if (open && placed) dialog.current?.focus();
	}, [open, placed]);

	const trapTab = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.key === 'Escape') {
			close();
			return;
		}
		if (e.key !== 'Tab' || !dialog.current) return;
		e.preventDefault();
		const items = [...dialog.current.querySelectorAll<HTMLElement>('button')];
		if (items.length === 0) return;
		const i = items.indexOf(document.activeElement as HTMLElement);
		const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i + 1) % items.length;
		items[next]?.focus();
	};

	// An omitted state is often deliberate (an APM drive has no IDLE_A); one the
	// drive is actually reporting is evidence the entry is incomplete.
	const currentFallback = profile.states.find(
		s => s.state === currentState && (s.source === 'fallback' || s.source === 'base'),
	);
	const shownStates = profile.states.map(s =>
		s.state === 'UNKNOWN' && currentState?.startsWith('UNKNOWN 0x')
			? { ...s, state: currentState as ProfileState['state'] }
			: s,
	);
	const watts = profile.variant?.wattage;
	const hasWatts = watts && Object.keys(watts).length > 0;

	// Clipboard access is unavailable over plain HTTP on a non-localhost origin,
	// which is how a NAS app is usually reached; offer the text to select instead.
	const canCopy = typeof navigator !== 'undefined' && !!navigator.clipboard;
	const copy = () => {
		navigator.clipboard.writeText(profileSummary(profile, model, currentState)).then(
			() => setCopied(true),
			() => {},
		);
	};

	return (
		<span style={{ display: 'inline-flex' }} onClick={e => e.stopPropagation()}>
			<button
				ref={btn}
				type="button"
				data-testid="drive-profile-button"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={`Drive database details for ${profile.name}`}
				title="Drive database details"
				onClick={() => {
					setCopied(false);
					setShowText(false);
					setOpen(o => !o);
				}}
				style={{
					display: 'inline-flex',
					padding: 0,
					border: 0,
					background: 'transparent',
					color: open ? 'var(--accent)' : 'var(--fg-3)',
					cursor: 'pointer',
				}}
			>
				<InfoIcon />
			</button>
			{open &&
				pos &&
				createPortal(
					<div onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onWheel={stop} onKeyDown={stop}>
						<div style={{ position: 'fixed', inset: 0, zIndex: 59 }} onClick={close} />
						<div
							ref={dialog}
							role="dialog"
							aria-modal="true"
							aria-label={`${profile.name} — drive database`}
							data-testid="drive-profile-popover"
							tabIndex={-1}
							onKeyDown={trapTab}
							style={{
								position: 'fixed',
								top: pos.top,
								bottom: pos.bottom,
								left: pos.left,
								width: POPOVER_WIDTH,
								maxWidth: 'calc(100vw - 16px)',
								maxHeight: pos.maxHeight,
								outline: 'none',
								overflowY: 'auto',
								zIndex: 60,
								background: 'var(--ink-1)',
								border: 'var(--border-1)',
								borderRadius: 'var(--r-sm)',
								boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
								padding: '10px 12px',
								display: 'flex',
								flexDirection: 'column',
								gap: 10,
								fontSize: 11,
								color: 'var(--fg-1)',
							}}
						>
							<div>
								<div style={{ fontWeight: 600, color: 'var(--fg-0)' }}>{profile.name}</div>
								<div style={{ fontSize: 10, color: 'var(--fg-3)', userSelect: 'all' }}>{model ?? 'model unknown'}</div>
							</div>

							<div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '3px 10px', fontSize: 10.5 }}>
								<span style={{ color: 'var(--fg-3)' }}>entry</span>
								<span>{entryKind(profile)}</span>
								<span style={{ color: 'var(--fg-3)' }}>match</span>
								<code style={{ fontSize: 10, wordBreak: 'break-all', color: 'var(--fg-2)' }}>{profile.match}</code>
								<span style={{ color: 'var(--fg-3)' }}>power mgmt</span>
								<span>{POWER_MGMT_LABEL[profile.power_mgmt]}</span>
								{profile.variant?.rpm !== undefined && (
									<>
										<span style={{ color: 'var(--fg-3)' }}>rpm</span>
										<span>{profile.variant.rpm}</span>
									</>
								)}
							</div>

							<div>
								<div style={sectionLabel}>POWER STATES → SPINWATCH TIER</div>
								<table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
									<tbody>
										{shownStates.map(s => {
											const current = currentState === s.state;
											const tier = TIER_LABEL[s.tier];
											const w = watts?.[s.state];
											return (
												<tr
													key={s.state}
													data-testid={`profile-state-${s.state}`}
													title={s.note}
													style={{
														background: current ? 'var(--ink-2)' : undefined,
														borderTop: s.state === 'UNKNOWN' ? '1px solid var(--ink-3)' : undefined,
													}}
												>
													<td style={{ padding: '2px 4px', fontWeight: current ? 700 : 400, whiteSpace: 'nowrap' }}>
														{current ? '● ' : ''}
														{s.state}
														{s.note ? ' *' : ''}
													</td>
													<td style={{ padding: '2px 4px', color: tier.color }}>{tier.text}</td>
													<td
														style={{
															padding: '2px 4px',
															color: s.source === 'fallback' || s.source === 'base' ? 'var(--warn)' : 'var(--fg-3)',
															fontSize: 9.5,
														}}
													>
														{SOURCE_LABEL[s.source]}
													</td>
													{hasWatts && (
														<td
															style={{
																padding: '2px 4px',
																textAlign: 'right',
																color: 'var(--fg-2)',
																whiteSpace: 'nowrap',
															}}
														>
															{w !== undefined ? `${w} W` : ''}
														</td>
													)}
												</tr>
											);
										})}
									</tbody>
								</table>
								{hasWatts && profile.variant?.source && (
									<div style={{ fontSize: 9.5, color: 'var(--fg-3)', marginTop: 3 }}>
										wattage source: {profile.variant.source}
									</div>
								)}
							</div>

							{profile.states.some(s => s.note) && (
								<div>
									<div style={sectionLabel}>STATE NOTES</div>
									{profile.states
										.filter(s => s.note)
										.map(s => (
											<div key={s.state} style={{ fontSize: 10.5, marginBottom: 3 }}>
												<b>{s.state}</b> — {s.note}
											</div>
										))}
								</div>
							)}

							{profile.notes && (
								<div>
									<div style={sectionLabel}>NOTES</div>
									<div style={{ fontSize: 10.5, lineHeight: 1.45 }}>{profile.notes}</div>
								</div>
							)}

							{currentState === 'UNSUPPORTED' && (
								<div style={{ fontSize: 10, color: 'var(--fg-2)', lineHeight: 1.4 }}>
									The probe does not read this drive's power state (non-ATA), so the power-level rows above do not apply
									to it.
								</div>
							)}

							{currentFallback && (
								<div data-testid="profile-incomplete" style={{ fontSize: 10, color: 'var(--warn)', lineHeight: 1.4 }}>
									The mapping for {currentFallback.state} is an inherited ATA default, unverified for this model. It is
									an estimate; specifications or observations can improve this entry.
								</div>
							)}

							{showText && (
								<pre
									data-testid="drive-profile-text"
									style={{ margin: 0, fontSize: 10, whiteSpace: 'pre-wrap', userSelect: 'all', color: 'var(--fg-2)' }}
								>
									{profileSummary(profile, model, currentState)}
								</pre>
							)}

							<div style={{ display: 'flex', justifyContent: 'flex-end' }}>
								<button
									type="button"
									className="dtp-chip"
									onClick={canCopy ? copy : () => setShowText(v => !v)}
									style={{ padding: '3px 8px', color: copied ? 'var(--accent)' : 'var(--fg-2)' }}
								>
									{canCopy ? (copied ? 'copied' : 'copy details') : showText ? 'hide text' : 'details as text'}
								</button>
							</div>
						</div>
					</div>,
					document.body,
				)}
		</span>
	);
}
