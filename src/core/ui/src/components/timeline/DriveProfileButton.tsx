import { Link } from 'react-router';
import { normalizeRawPowerState } from '@spinwatch/shared';
import type { ProfileState } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { ASSUMED_TITLE, isAssumed, modelPath, POWER_MGMT_LABEL, TIER_TEXT } from '../drives/profile';
import { InfoPopover } from '../ui/InfoPopover';

const TIER_COLOR: Record<ProfileState['tier'], string> = {
	spinning: 'var(--accent)',
	low_power: 'var(--fg-1)',
	sleep: 'var(--fg-2)',
	unreadable: 'var(--fg-3)',
	unsupported: 'var(--fg-3)',
};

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

const cell = { padding: '2px 4px' } as const;

// Only what this drive has been seen doing; everything else about its model is on Drive models.
export function DriveProfileButton({ disk }: { disk: Disk }) {
	const { profile, model } = disk;
	const reading =
		disk.present !== false && disk.current_raw_state ? normalizeRawPowerState(disk.current_raw_state) : null;
	const seen = new Set(disk.observed_states);
	// The drive's unknown byte takes the place of the entry's UNKNOWN row.
	const states = profile.states
		.map(s => (s.state === 'UNKNOWN' && reading?.startsWith('UNKNOWN 0x') ? { ...s, state: reading } : s))
		.filter(s =>
			s.source === 'probe' || s.source === 'unrecognised'
				? s.state === reading && s.state !== 'UNSUPPORTED'
				: s.state === reading || seen.has(s.state),
		);
	const watts = profile.variant?.wattage ?? {};
	const summary = [
		profile.generic ? null : model,
		profile.variant?.rpm && `${profile.variant.rpm} rpm`,
		profile.power_mgmt !== 'unknown' && POWER_MGMT_LABEL[profile.power_mgmt],
	].filter(Boolean);
	const name = profile.generic ? (model ?? 'Model not reported') : profile.name;

	return (
		<InfoPopover
			icon={<InfoIcon />}
			label={`Drive details for ${name}`}
			dialogLabel={`${name} — drive details`}
			width={300}
			testId="drive-profile-popover"
			buttonTestId="drive-profile-button"
		>
			<div>
				<div style={{ fontWeight: 600, color: 'var(--fg-0)' }}>{name}</div>
				{summary.length > 0 && <div style={{ fontSize: 10, color: 'var(--fg-3)' }}>{summary.join(' · ')}</div>}
			</div>

			{states.length > 0 && (
				<table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
					<caption style={{ textAlign: 'left', fontSize: 10, color: 'var(--fg-3)', paddingBottom: 4 }}>
						Seen in the last 30 days
					</caption>
					<tbody>
						{states.map(s => {
							const current = s.state === reading;
							return (
								<tr
									key={s.state}
									data-testid={`profile-state-${s.state}`}
									style={{ background: current ? 'var(--ink-2)' : undefined }}
								>
									<td style={{ ...cell, fontWeight: current ? 700 : 400, whiteSpace: 'nowrap' }}>
										{s.state}
										{current && <span style={{ fontWeight: 400, color: 'var(--fg-3)' }}> · now</span>}
									</td>
									<td style={{ ...cell, color: TIER_COLOR[s.tier] }}>
										{TIER_TEXT[s.tier]}
										{isAssumed(s) && !profile.generic && (
											<span title={ASSUMED_TITLE} style={{ color: 'var(--fg-3)' }}>
												{' '}
												(assumed)
											</span>
										)}
									</td>
									<td style={{ ...cell, textAlign: 'right', color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>
										{watts[s.state] === undefined ? '' : `${watts[s.state]} W`}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}

			{reading === 'UNSUPPORTED' && <div>SpinWatch cannot read this drive’s power state.</div>}
			{profile.generic && (
				<div style={{ color: 'var(--warn)' }}>
					Not in the drive database{states.length > 0 && ', so these power levels are assumed'}.
				</div>
			)}
			<Link to={modelPath(model)}>Full details →</Link>
		</InfoPopover>
	);
}
