import { Link } from 'react-router';
import { normalizeRawPowerState } from '@spinwatch/shared';
import type { DriveProfile, ProfileState, RawPowerState, WattEstimates } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { Badge } from '../ui/Badge';
import { InfoPopover } from '../ui/InfoPopover';
import { driveName, stateWord } from './FleetStrip';
import { ASSUMED_TITLE, isAssumed, modelAnchor, POWER_MGMT_LABEL, TIER_TEXT } from './profile';
import { fmtWatts, powerPath } from './range';

const DOT: Record<ProfileState['tier'], string> = {
	spinning: 'awake',
	low_power: 'low_power',
	sleep: 'standby',
	unreadable: 'unobserved',
	unsupported: 'unobserved',
};

type Estimates = WattEstimates[string];
type Figure = { watts: number; estimate?: string };

const LEVEL_HELP = { label: 'About assumed power levels', text: ASSUMED_TITLE };
const WATTS_HELP = { label: 'About estimated watts', text: 'No data for this model. Estimated from similar drives.' };

function figure(p: DriveProfile, estimates: Estimates, state: RawPowerState): Figure | null {
	const watts = p.variant?.wattage?.[state];
	if (watts !== undefined) return { watts };
	const e = estimates[state];
	return e ? { watts: e.watts, estimate: e.basis } : null;
}

const fmtFigure = (f: Figure) => `${f.estimate === undefined ? '' : '~'}${fmtWatts(f.watts)}`;

/** Idle against asleep, on published figures where the model has them. */
function savings(p: DriveProfile, estimates: Estimates): { idle: Figure; asleep: Figure; saved: Figure } | null {
	const pick = (states: RawPowerState[]) => {
		const all = states.map(s => figure(p, estimates, s)).filter(f => f !== null);
		return all.find(f => f.estimate === undefined) ?? all[0];
	};
	const idle = pick(['IDLE', 'IDLE_A']);
	const asleep = pick(['STANDBY', 'STANDBY_Z']);
	if (!idle || !asleep) return null;
	// From the rounded figures, so the subtraction on screen adds up.
	const watts = Number(idle.watts.toFixed(1)) - Number(asleep.watts.toFixed(1));
	if (watts <= 0) return null;
	const estimated = idle.estimate !== undefined || asleep.estimate !== undefined;
	return { idle, asleep, saved: { watts, ...(estimated ? { estimate: WATTS_HELP.text } : {}) } };
}

function Stat({ label, value }: { label: string; value: Figure }) {
	return (
		<div>
			<dt>{label}</dt>
			<dd className={value.estimate === undefined ? undefined : 'sw-model__assumed'} title={value.estimate}>
				{fmtFigure(value)}
			</dd>
		</div>
	);
}

/** A value with no data behind it for this model. The first of its kind on a card says what the style means. */
function Assumed({ value, title, help }: { value: string; title: string; help?: { label: string; text: string } }) {
	return (
		<span className="sw-model__assumed">
			<span title={title}>{value}</span>
			{help && (
				<InfoPopover icon="?" label={help.label} dialogLabel={help.label} title={help.text} width={220}>
					{help.text}
				</InfoPopover>
			)}
		</span>
	);
}

function DriveLinks({ disks }: { disks: Disk[] }) {
	return disks.map((d, i) => (
		<span key={d.id}>
			{i > 0 && ', '}
			<Link to={powerPath(d.id)}>{driveName(d)}</Link>
		</span>
	));
}

const reading = (d: Disk): string | null =>
	d.present !== false && d.current_raw_state ? normalizeRawPowerState(d.current_raw_state) : null;

/** One model's drive database entry, and what the drives here do with it. */
export function DriveModelCard({
	model,
	disks,
	estimates = {},
}: {
	model: string | null;
	disks: Disk[];
	estimates?: Estimates;
}) {
	const p = disks[0]!.profile;
	const id = modelAnchor(model);
	const title = p.generic ? (model ?? 'Model not reported') : p.name;
	const unsupported = disks.every(d => d.current_tier === 'unsupported');
	// The rest name a failed or unknown reading, not a power level.
	const levels =
		unsupported && p.generic ? [] : p.states.filter(s => s.source !== 'probe' && s.source !== 'unrecognised');
	const now = (state: string) => disks.filter(d => reading(d) === state);
	const seen = new Set(disks.flatMap(d => [...(d.observed_states ?? []), reading(d)]));
	const used = levels.filter(s => seen.has(s.state));
	const rest = levels.filter(s => !seen.has(s.state));
	const elsewhere = disks.filter(d => !levels.some(s => s.state === reading(d)));
	const saves = unsupported ? null : savings(p, estimates);
	const facts = [
		model !== title && model,
		p.variant?.rpm && `${p.variant.rpm} RPM`,
		p.power_mgmt !== 'unknown' && POWER_MGMT_LABEL[p.power_mgmt],
	].filter(Boolean);
	const shown = [...used, ...rest];
	const firstAssumed = shown.find(isAssumed);
	const firstEstimate = shown.find(s => figure(p, estimates, s.state)?.estimate !== undefined);

	const table = (states: ProfileState[], label: string) => (
		<table className="sw-table sw-model__table" aria-label={label}>
			<thead>
				<tr>
					<th>State</th>
					<th>Power level</th>
					<th className="sw-table__num">Watts</th>
					<th>Your drives</th>
				</tr>
			</thead>
			<tbody>
				{states.map(s => {
					const f = figure(p, estimates, s.state);
					const here = now(s.state);
					return (
						<tr key={s.state}>
							<td>{s.state}</td>
							<td>
								<span className="sw-model__level">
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
								{s.label && ' '}
								{s.label && <span className="sw-model__label">{s.label}</span>}
							</td>
							<td className="sw-table__num">
								{!f ? (
									'—'
								) : f.estimate === undefined ? (
									<span title={p.variant?.source && `Source: ${p.variant.source}`}>{fmtFigure(f)}</span>
								) : (
									<Assumed
										value={fmtFigure(f)}
										title={f.estimate}
										help={s === firstEstimate ? WATTS_HELP : undefined}
									/>
								)}
							</td>
							<td>
								{here.length > 0 ? (
									<>
										<DriveLinks disks={here} /> now
									</>
								) : (
									seen.has(s.state) && <span className="sw-fg-3">seen recently</span>
								)}
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);

	return (
		<section id={id} className="sw-card sw-model" aria-labelledby={`${id}-name`}>
			<header className="sw-model__head">
				<div>
					<div className="sw-model__title">
						<h2 id={`${id}-name`} className="sw-model__name">
							{title}
						</h2>
						{p.generic && model && <Badge tone="warn">Not in database</Badge>}
					</div>
					{facts.length > 0 && <div className="sw-model__facts">{facts.join(' · ')}</div>}
					{unsupported ? (
						<div className="sw-model__facts">
							<DriveLinks disks={disks} /> · power state can’t be read
						</div>
					) : (
						elsewhere.map(d => (
							<div key={d.id} className="sw-model__facts">
								<DriveLinks disks={[d]} /> · {stateWord(d.current_tier, d.present !== false).word}
							</div>
						))
					)}
				</div>
				{saves && (
					<dl className="sw-model__saves">
						<Stat label="Idle" value={saves.idle} />
						<Stat label="Asleep" value={saves.asleep} />
						<Stat label="Sleep saves" value={saves.saved} />
					</dl>
				)}
			</header>
			{used.length > 0 && table(used, `Power levels in use, ${title}`)}
			{p.tip && <p className="sw-model__tip">{p.tip}</p>}
			{rest.length > 0 && (
				<details className="sw-model__more" open={used.length === 0 && !unsupported}>
					<summary>
						{rest.length} {used.length > 0 && 'more '}
						{rest.length === 1 ? 'level' : 'levels'}
					</summary>
					{table(rest, `Other power levels, ${title}`)}
				</details>
			)}
		</section>
	);
}
