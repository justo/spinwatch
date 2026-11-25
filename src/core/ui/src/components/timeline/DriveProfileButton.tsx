import type { DriveProfile, PowerMgmt, ProfileState } from '@spinwatch/shared';
import { InfoPopover } from '../ui/InfoPopover';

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

function entryKind(p: DriveProfile): string {
	if (p.generic) return 'no match · generic fallback';
	if (p.researched) return 'model-specific entry';
	return 'smartmontools entry · unverified defaults';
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

	return (
		<InfoPopover
			icon={<InfoIcon />}
			label={`Drive database details for ${profile.name}`}
			dialogLabel={`${profile.name} — drive database`}
			testId="drive-profile-popover"
			buttonTestId="drive-profile-button"
		>
			<div>
				<div style={{ fontWeight: 600, color: 'var(--fg-0)' }}>{profile.name}</div>
				<div style={{ fontSize: 10, color: 'var(--fg-3)', userSelect: 'all' }}>{model ?? 'model unknown'}</div>
			</div>

			<div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '3px 10px', fontSize: 10.5 }}>
				<span style={{ color: 'var(--fg-3)' }}>entry</span>
				<span>{entryKind(profile)}</span>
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
					Non-ATA drive: the rows above do not apply.
				</div>
			)}

			{currentFallback && (
				<div data-testid="profile-incomplete" style={{ fontSize: 10, color: 'var(--warn)', lineHeight: 1.4 }}>
					The mapping for {currentFallback.state} is an inherited ATA default, unverified for this model. It is an
					estimate; specifications or observations can improve this entry.
				</div>
			)}
		</InfoPopover>
	);
}
