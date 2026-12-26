import { normalizeRawPowerState } from '@spinwatch/shared';
import type { ProfileState } from '@spinwatch/shared';
import type { Disk } from '../../api';
import {
	DRIVE_DATABASE_ID,
	entryKind,
	isDefault,
	POWER_MGMT_LABEL,
	profileStates,
	SOURCE_TEXT,
	TIER_TEXT,
} from './profile';

const DOT: Record<ProfileState['tier'], string> = {
	spinning: 'awake',
	low_power: 'low_power',
	sleep: 'standby',
	unreadable: 'unobserved',
	unsupported: 'unobserved',
};

function caveat(disk: Disk): string | null {
	if (disk.current_tier === 'unsupported')
		return 'SpinWatch cannot read this drive’s power state, so the power levels below do not apply to it.';
	if (disk.profile.generic)
		return 'The drive database has no entry for this model. The power levels below are ATA defaults, unverified for this drive.';
	if (!disk.profile.researched)
		return 'The power levels below are ATA defaults. They have not been verified for this model.';
	return null;
}

export function DriveDatabase({ disk }: { disk: Disk }) {
	const p = disk.profile;
	const reading =
		disk.present !== false && disk.current_raw_state ? normalizeRawPowerState(disk.current_raw_state) : null;
	const watts = p.variant?.wattage ?? {};
	// Readings that name no power level only matter while the drive reports one.
	const states = profileStates(p, reading).filter(
		s => (s.source !== 'probe' && s.source !== 'unrecognised') || s.state === reading,
	);
	const hasNotes = states.some(s => s.note);
	const warning = caveat(disk);
	const facts: [string, string][] = [
		['Entry', p.name],
		['Match', entryKind(p)],
		['Speed', p.variant?.rpm ? `${p.variant.rpm} rpm` : 'unknown'],
		['Power management', POWER_MGMT_LABEL[p.power_mgmt]],
		['Wattage source', p.variant?.source ?? 'none'],
	];

	return (
		<section id={DRIVE_DATABASE_ID} className="sw-dd__section sw-dd__db" aria-labelledby="sw-dd-db">
			<div className="sw-dd__section-head">
				<h3 id="sw-dd-db" className="eyebrow">
					Drive database
				</h3>
				<span className="sw-fg-3">What SpinWatch knows about {disk.model ?? 'this drive'}</span>
			</div>
			<dl className="sw-insp__facts">
				{facts.map(([label, value]) => (
					<div key={label} className="sw-insp__fact">
						<dt>{label}</dt>
						<dd>{value}</dd>
					</div>
				))}
			</dl>
			{warning && <p className="sw-dd__para sw-dd__warm">{warning}</p>}
			{p.notes && !p.generic && <p className="sw-dd__para">{p.notes}</p>}
			{states.length > 0 && (
				<div className="sw-table-wrap">
					<table className="sw-table sw-table--stack">
						<thead>
							<tr>
								<th>State</th>
								<th>Power level</th>
								<th className="sw-table__num">Watts</th>
								<th>Basis</th>
								{hasNotes && <th>Note</th>}
							</tr>
						</thead>
						<tbody>
							{states.map(s => (
								<tr key={s.state}>
									<td data-label="State">
										{s.state}
										{s.state === reading && <span className="sw-dd__tag">now</span>}
									</td>
									<td data-label="Level">
										<span>
											<span className={`sw-dd__dot sw-dd__p--${DOT[s.tier]}`} />
											{TIER_TEXT[s.tier]}
										</span>
									</td>
									<td className="sw-table__num" data-label="Watts">
										{watts[s.state] === undefined ? '—' : `${watts[s.state]} W`}
									</td>
									<td data-label="Basis" className={isDefault(s) ? 'sw-dd__warm' : undefined}>
										{SOURCE_TEXT[s.source]}
									</td>
									{hasNotes && (
										<td data-label="Note" className="sw-dd__db-note">
											{s.note}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}
