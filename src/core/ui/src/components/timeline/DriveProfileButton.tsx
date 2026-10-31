import { useLayoutEffect, useRef, useState } from 'react';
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
	researched: 'researched',
	base: 'ATA default',
	fallback: 'not listed · defaulted',
};

const POPOVER_WIDTH = 360;
const MIN_VISIBLE_HEIGHT = 420;

function entryKind(p: DriveProfile): string {
	if (p.generic) return 'no match · generic fallback';
	if (p.researched) return 'researched entry';
	return 'smartmontools entry · ATA defaults';
}

export function profileSummary(p: DriveProfile, model: string | null): string {
	const lines = [
		`model: ${model ?? '—'}`,
		`hdddb entry: ${p.name} (${entryKind(p)})`,
		`match: ${p.match}`,
		`power management: ${POWER_MGMT_LABEL[p.power_mgmt]}`,
	];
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
	const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
	const [copied, setCopied] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	useEscape(open, () => setOpen(false));

	// Portalled and fixed: the disk rows sit inside the timeline's clipped surface.
	useLayoutEffect(() => {
		if (!open || !btn.current) return;
		const r = btn.current.getBoundingClientRect();
		const left = Math.max(8, Math.min(r.left, window.innerWidth - POPOVER_WIDTH - 8));
		setPos({ top: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - MIN_VISIBLE_HEIGHT)), left });
	}, [open]);

	const watts = profile.variant?.wattage;
	const hasWatts = watts && Object.keys(watts).length > 0;

	const copy = () => {
		navigator.clipboard
			?.writeText(profileSummary(profile, model))
			.then(() => setCopied(true))
			.catch(() => {});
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
					<>
						<div style={{ position: 'fixed', inset: 0, zIndex: 59 }} onClick={() => setOpen(false)} />
						<div
							role="dialog"
							aria-label={`${profile.name} — drive database`}
							data-testid="drive-profile-popover"
							style={{
								position: 'fixed',
								top: pos.top,
								left: pos.left,
								width: POPOVER_WIDTH,
								maxWidth: 'calc(100vw - 16px)',
								maxHeight: 'calc(100vh - 24px)',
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
										{profile.states.map(s => {
											const current = currentState === s.state;
											const tier = TIER_LABEL[s.tier];
											const w = watts?.[s.state];
											return (
												<tr
													key={s.state}
													data-testid={`profile-state-${s.state}`}
													title={s.note}
													style={{ background: current ? 'var(--ink-2)' : undefined }}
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
															color: s.source === 'fallback' ? 'var(--warn)' : 'var(--fg-3)',
															fontSize: 9.5,
														}}
													>
														{SOURCE_LABEL[s.source]}
													</td>
													{hasWatts && (
														<td style={{ padding: '2px 4px', textAlign: 'right', color: 'var(--fg-2)' }}>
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

							{profile.states.some(s => s.source === 'fallback') && (
								<div style={{ fontSize: 10, color: 'var(--warn)', lineHeight: 1.4 }}>
									States marked “not listed” are missing from this drive's entry and currently default to asleep. If
									this drive reports one, its alerts will count it as asleep.
								</div>
							)}

							<div style={{ display: 'flex', justifyContent: 'flex-end' }}>
								<button
									type="button"
									className="dtp-chip"
									onClick={copy}
									style={{ padding: '3px 8px', color: copied ? 'var(--accent)' : 'var(--fg-2)' }}
								>
									{copied ? 'copied' : 'copy details'}
								</button>
							</div>
						</div>
					</>,
					document.body,
				)}
		</span>
	);
}
