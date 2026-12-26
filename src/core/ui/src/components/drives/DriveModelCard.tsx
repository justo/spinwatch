import { Link } from 'react-router';
import { normalizeRawPowerState } from '@spinwatch/shared';
import type { ProfileState, WattEstimates } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { Badge } from '../ui/Badge';
import { InfoPopover } from '../ui/InfoPopover';
import { driveName, stateWord } from './FleetStrip';
import { ASSUMED_TITLE, type Coverage, coverage, isAssumed, modelAnchor, POWER_MGMT_LABEL, TIER_TEXT } from './profile';
import { fmtWatts, powerPath } from './range';

const DOT: Record<ProfileState['tier'], string> = {
	spinning: 'awake',
	low_power: 'low_power',
	sleep: 'standby',
	unreadable: 'unobserved',
	unsupported: 'unobserved',
};

const COVERAGE_NOTE: Record<Coverage, string | null> = {
	researched: null,
	partial: 'The power levels below are the standard ATA meanings, not confirmed for this model.',
	recognised:
		'The drive database knows this family’s name and nothing more. The power levels below are the standard ATA meanings, not confirmed for this model.',
	missing: 'The drive database has no entry for this model. The power levels below are the standard ATA meanings.',
};

function DriveLink({ disk }: { disk: Disk }) {
	const present = disk.present !== false;
	const st = stateWord(disk.current_tier, present);
	const raw = present && disk.current_raw_state ? normalizeRawPowerState(disk.current_raw_state) : null;
	const named = raw !== null && raw !== 'UNREADABLE' && raw !== 'UNSUPPORTED';
	return (
		<li>
			<Link to={powerPath(disk.id)}>{driveName(disk)}</Link>
			<span className={`sw-dd__state sw-dd__state--${st.key}`}>
				{st.glyph} {st.word}
				{named && ` · ${raw}`}
			</span>
		</li>
	);
}

/** A value nobody has confirmed for this model. The first of its kind in a table says what the style means. */
function Assumed({ value, title, help }: { value: string; title: string; help?: { label: string; text: string } }) {
	return (
		<span className="sw-model__assumed">
			<span title={title}>{value}</span>
			{help && (
				<InfoPopover icon="?" label={help.label} dialogLabel={help.label} title={help.text} width={260}>
					{help.text}
				</InfoPopover>
			)}
		</span>
	);
}

const LEVEL_HELP = {
	label: 'About assumed power levels',
	text: 'Grey italic levels are assumed: they are the standard ATA meaning of the state, not confirmed for this model.',
};
const WATTS_HELP = {
	label: 'About estimated watts',
	text: 'Grey italic watts are estimated from similar drives, because this model has no published figure for that state. Hover over or tap an estimate to see how it was worked out.',
};

/** One model's drive database entry, and the drives here that use it. */
export function DriveModelCard({
	model,
	disks,
	estimates = {},
}: {
	model: string | null;
	disks: Disk[];
	estimates?: WattEstimates[string];
}) {
	const p = disks[0]!.profile;
	const id = modelAnchor(model);
	const watts = p.variant?.wattage ?? {};
	// The other two name a failed or unknown reading, not a power level.
	const unsupported = disks.every(d => d.current_tier === 'unsupported');
	const states =
		unsupported && p.generic ? [] : p.states.filter(s => s.source !== 'probe' && s.source !== 'unrecognised');
	const confirmed = states.filter(s => !isAssumed(s)).length;
	const published = states.filter(s => watts[s.state] !== undefined).length;
	const firstAssumed = states.find(isAssumed);
	const firstEstimate = states.find(s => watts[s.state] === undefined && estimates[s.state]);
	const hasNotes = states.some(s => s.note);
	const title = p.generic ? (model ?? 'Model not reported') : p.name;
	const facts: [string, string][] = [
		['Speed', p.variant?.rpm ? `${p.variant.rpm} rpm` : 'unknown'],
		['Power management', POWER_MGMT_LABEL[p.power_mgmt]],
		['Wattage source', p.variant?.source ?? 'none'],
	];
	let note = COVERAGE_NOTE[coverage(p)];
	if (!model) note = 'These drives do not report a model, so there is nothing to look up.';
	if (unsupported)
		note = p.generic
			? 'The drive database has no entry for this model, and SpinWatch cannot read its power state.'
			: 'SpinWatch cannot read this model’s power state, so the power levels below do not apply.';

	return (
		<section id={id} className="sw-card sw-model" aria-labelledby={`${id}-name`}>
			<header className="sw-model__head">
				<div>
					<h2 id={`${id}-name`} className="sw-model__name">
						{title}
					</h2>
					{model && model !== title && <div className="sw-model__number">{model}</div>}
				</div>
				{p.generic ? (
					<Badge tone="warn">Not in database</Badge>
				) : (
					<div className="sw-model__counts">
						<Badge tone="neutral">
							Levels {confirmed} of {states.length} confirmed
						</Badge>
						<Badge tone="neutral">
							Watts {published} of {states.length} published
						</Badge>
					</div>
				)}
			</header>
			<div className="sw-model__body">
				<ul className="sw-model__drives" aria-label="Drives of this model">
					{disks.map(d => (
						<DriveLink key={d.id} disk={d} />
					))}
				</ul>
				<dl className="sw-insp__facts">
					{facts.map(([label, value]) => (
						<div key={label} className="sw-insp__fact">
							<dt>{label}</dt>
							<dd>{value}</dd>
						</div>
					))}
				</dl>
				{note && <p className={`sw-dd__para${p.generic || unsupported ? ' sw-dd__warm' : ''}`}>{note}</p>}
				{p.notes && !p.generic && <p className="sw-dd__para">{p.notes}</p>}
				{states.length > 0 && (
					<div className="sw-table-wrap">
						<table className="sw-table sw-table--stack">
							<thead>
								<tr>
									<th>State</th>
									<th>Power level</th>
									<th className="sw-table__num">Watts</th>
									{hasNotes && <th>Note</th>}
								</tr>
							</thead>
							<tbody>
								{states.map(s => {
									const estimate = estimates[s.state];
									return (
										<tr key={s.state}>
											<td data-label="State">{s.state}</td>
											<td data-label="Level">
												<span>
													<span className={`sw-dd__dot sw-dd__p--${DOT[s.tier]}`} />
													{isAssumed(s) ? (
														<Assumed
															value={TIER_TEXT[s.tier]}
															title={ASSUMED_TITLE}
															help={s === firstAssumed ? LEVEL_HELP : undefined}
														/>
													) : (
														TIER_TEXT[s.tier]
													)}
												</span>
											</td>
											<td className="sw-table__num" data-label="Watts">
												{watts[s.state] !== undefined ? (
													`${watts[s.state]} W`
												) : estimate ? (
													<Assumed
														value={`~${fmtWatts(estimate.watts)}`}
														title={estimate.basis}
														help={s === firstEstimate ? WATTS_HELP : undefined}
													/>
												) : (
													'—'
												)}
											</td>
											{hasNotes && (
												<td data-label="Note" className="sw-model__note">
													{s.note}
												</td>
											)}
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</div>
		</section>
	);
}
