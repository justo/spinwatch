import { Link } from 'react-router';
import { normalizeRawPowerState } from '@spinwatch/shared';
import type { ProfileState, WattEstimates } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { Badge } from '../ui/Badge';
import { driveName, stateWord } from './FleetStrip';
import {
	ASSUMED_TITLE,
	type Coverage,
	coverage,
	isAssumed,
	modelAnchor,
	POWER_MGMT_LABEL,
	SOURCE_TEXT,
	TIER_TEXT,
} from './profile';
import { fmtWatts, powerPath } from './range';

const DOT: Record<ProfileState['tier'], string> = {
	spinning: 'awake',
	low_power: 'low_power',
	sleep: 'standby',
	unreadable: 'unobserved',
	unsupported: 'unobserved',
};

const COVERAGE: Record<Coverage, { label: string; tone: 'ok' | 'info' | 'neutral' | 'warn'; note: string | null }> = {
	researched: { label: 'Researched', tone: 'ok', note: null },
	partial: {
		label: 'Partly researched',
		tone: 'info',
		note: 'The power levels below are the standard ATA meanings, not confirmed for this model.',
	},
	recognised: {
		label: 'Recognised only',
		tone: 'neutral',
		note: 'The drive database knows this family’s name and nothing more. The power levels below are the standard ATA meanings, not confirmed for this model.',
	},
	missing: {
		label: 'Not in database',
		tone: 'warn',
		note: 'The drive database has no entry for this model. The power levels below are the standard ATA meanings.',
	},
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

function Watts({ published, estimate }: { published?: number; estimate?: { watts: number; basis: string } }) {
	if (published !== undefined) return `${published} W`;
	if (!estimate) return '—';
	return (
		<span className="sw-model__est" title={estimate.basis}>
			~{fmtWatts(estimate.watts)}
		</span>
	);
}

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
	const cover = COVERAGE[coverage(p)];
	const watts = p.variant?.wattage ?? {};
	// The other two name a failed or unknown reading, not a power level.
	const unsupported = disks.every(d => d.current_tier === 'unsupported');
	const states =
		unsupported && p.generic ? [] : p.states.filter(s => s.source !== 'probe' && s.source !== 'unrecognised');
	const hasEstimates = states.some(s => watts[s.state] === undefined && estimates[s.state]);
	const hasNotes = states.some(s => s.note);
	const title = p.generic ? (model ?? 'Model not reported') : p.name;
	const facts: [string, string][] = [
		['Speed', p.variant?.rpm ? `${p.variant.rpm} rpm` : 'unknown'],
		['Power management', POWER_MGMT_LABEL[p.power_mgmt]],
		['Wattage source', p.variant?.source ?? 'none'],
	];
	let note = cover.note;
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
				<Badge tone={cover.tone}>{cover.label}</Badge>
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
									<th>Basis</th>
									<th className="sw-table__num">Watts</th>
									{hasNotes && <th>Note</th>}
								</tr>
							</thead>
							<tbody>
								{states.map(s => (
									<tr key={s.state}>
										<td data-label="State">{s.state}</td>
										<td data-label="Level">
											<span>
												<span className={`sw-dd__dot sw-dd__p--${DOT[s.tier]}`} />
												{TIER_TEXT[s.tier]}
											</span>
										</td>
										<td data-label="Basis">
											{isAssumed(s) ? (
												<span className="sw-fg-3" title={ASSUMED_TITLE}>
													{SOURCE_TEXT[s.source]}
												</span>
											) : (
												SOURCE_TEXT[s.source]
											)}
										</td>
										<td className="sw-table__num" data-label="Watts">
											<Watts published={watts[s.state]} estimate={estimates[s.state]} />
										</td>
										{hasNotes && (
											<td data-label="Note" className="sw-model__note">
												{s.note}
											</td>
										)}
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
				{hasEstimates && (
					<p className="sw-model__key">
						<span className="sw-model__est">~</span> Estimated from similar drives, where this model has no published
						figure.
					</p>
				)}
			</div>
		</section>
	);
}
