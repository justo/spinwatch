import type { DrivePower, PowerStateRow, RawPowerState } from '@spinwatch/shared';
import { fmtDur } from '../timeline/lib/format';
import { pricedState } from './geometry';
import { InfoPopover } from '../ui/InfoPopover';
import { CAVEAT_TEXT, type DriveRange, fmtEnergy, fmtPct, fmtWatts, rangeLabel, rangeShort } from './range';

const NO_ACTIVE = 'No datasheet figure for ACTIVE: busy time is priced at the idle wattage, so this is a lower bound.';

type Segment = { key: 'busy' | 'awake' | 'low_power' | 'standby'; wh: number; typical?: true };

// Actual energy stacked by what the drive was doing, for the bar beside the estimate.
function segments(rows: PowerStateRow[]): Segment[] {
	const acc = new Map<Segment['key'], Segment>();
	for (const r of rows) {
		if (r.wh === null) continue;
		const key =
			r.priced_as === 'ACTIVE'
				? 'busy'
				: r.tier === 'sleep'
					? 'standby'
					: r.tier === 'low_power'
						? 'low_power'
						: 'awake';
		const segment = acc.get(key) ?? { key, wh: 0 };
		segment.wh += r.wh;
		if (r.typical) segment.typical = true;
		acc.set(key, segment);
	}
	return (['busy', 'awake', 'low_power', 'standby'] as const)
		.map(key => acc.get(key))
		.filter((segment): segment is Segment => segment !== undefined && segment.wh > 0);
}

const SEGMENT_LABEL: Record<Segment['key'], string> = {
	busy: 'busy (ACTIVE)',
	awake: 'idle, spinning',
	low_power: 'low power',
	standby: 'standby',
};

function Tile({ label, value, note, typical }: { label: string; value: string; note: string; typical?: true }) {
	return (
		<div className={`sw-dd__tilestat${typical ? ' is-estimated' : ''}`}>
			<span className="eyebrow">{label}</span>
			<span className={`sw-dd__tilestat-value${typical ? ' sw-dd__est-num' : ''}`}>{value}</span>
			<span className="sw-dd__tilestat-note">{note}</span>
		</div>
	);
}

function stateLabel(r: PowerStateRow): string {
	if (r.reading === 'ACTIVE' && r.priced_as === 'ACTIVE') return 'ACTIVE · busy';
	if (r.reading === 'ACTIVE') return 'IDLE · not busy';
	if (r.priced_as === 'ACTIVE') return `ACTIVE · busy in ${r.reading}`;
	return r.reading;
}

export function PowerSection({
	power,
	range,
	windowLabel,
}: {
	power: DrivePower;
	range: DriveRange;
	windowLabel?: string;
}) {
	const t = power.totals;
	const segs = segments(power.states);
	const scale = Math.max(t.no_standby_wh ?? 0, t.used_wh ?? 0, ...segs.map(s => s.wh), 1e-9);
	const short = windowLabel ?? rangeShort(range);
	const current: RawPowerState | null = pricedState(power.now.reading);
	const totalWh = t.used_wh;
	const tail = t.timer_tail;
	const typical = t.typical;
	const typicalRows = power.states.some(r => r.typical);
	const estimated = typical || t.baseline?.typical || power.now.typical || tail?.typical || typicalRows;
	const caveats = t.caveats.filter(c => c !== 'no_profile');

	if (t.caveats.includes('no_profile')) {
		return (
			<div className="sw-dd__section">
				<span className="eyebrow">Power · {windowLabel ?? rangeLabel(range, power.from)}</span>
				<p className="sw-dd__para">{CAVEAT_TEXT.no_profile} Time in each state is still recorded above.</p>
			</div>
		);
	}

	return (
		<div className="sw-dd__section">
			<div className="sw-dd__section-head">
				<span className="eyebrow">Power · {windowLabel ?? rangeLabel(range, power.from)}</span>
				<span className="sw-fg-3">
					{estimated
						? 'Includes typical-drive wattage where model data is missing'
						: 'Estimated from time in each recorded state and model-specific wattage'}
				</span>
			</div>

			<div className="sw-dd__headline">
				<span className={`sw-dd__big sw-dd__saved-text${typical?.saved ? ' sw-dd__est-num' : ''}`}>
					{fmtEnergy(t.saved_wh)}
				</span>
				<span>
					saved by standby · {short}
					{t.saved_pct !== null && (
						<>
							{' · '}
							<b className={typical?.saved || typical?.no_standby ? 'sw-dd__est-num' : undefined}>
								{fmtPct(t.saved_pct)}
							</b>{' '}
							below the no-standby estimate
						</>
					)}
				</span>
			</div>

			<div
				className="sw-dd__bars"
				role="img"
				aria-label={`No-standby estimate ${fmtEnergy(t.no_standby_wh)}, actual ${fmtEnergy(t.used_wh)}`}
			>
				<span className="sw-dd__bars-label">No-standby estimate</span>
				<div className={`sw-dd__barrow${typical?.no_standby ? ' is-estimated' : ''}`}>
					{t.no_standby_wh !== null && (
						<span
							className={`sw-dd__bar-est${typical?.no_standby ? ' is-estimated' : ''}`}
							style={{ width: `${(t.no_standby_wh / scale) * 100}%` }}
						/>
					)}
				</div>
				<span className={`sw-dd__bars-value${typical?.no_standby ? ' sw-dd__est-num' : ''}`}>
					{fmtEnergy(t.no_standby_wh)}
				</span>
				<span className="sw-dd__bars-label">Actual</span>
				<div className={`sw-dd__barrow${typical?.used ? ' is-estimated' : ''}`}>
					{totalWh !== null &&
						segs.map(s => (
							<span
								key={s.key}
								className={`sw-dd__bar-seg sw-dd__bar-seg--${s.key}${s.typical ? ' is-estimated' : ''}`}
								style={{ width: `${(s.wh / scale) * 100}%` }}
								title={`${SEGMENT_LABEL[s.key]} · ${fmtEnergy(s.wh)}`}
							/>
						))}
				</div>
				<span className={`sw-dd__bars-value${typical?.used ? ' sw-dd__est-num' : ''}`}>{fmtEnergy(t.used_wh)}</span>
			</div>
			<p className="sw-dd__para">
				No-standby estimate: each standby period replaced with the power state recorded immediately before it
				{t.baseline && (
					<>
						{' '}
						(mostly {t.baseline.state},{' '}
						<span className={t.baseline.typical ? 'sw-dd__est-num' : undefined}>{fmtWatts(t.baseline.watts)}</span>)
					</>
				)}
				, everything else as recorded. Saved = no-standby estimate − actual.
			</p>

			<div className="sw-dd__tilestats">
				<Tile
					label="Draw now"
					typical={power.now.typical}
					value={`${power.now.lower_bound && power.now.watts !== null ? '≥ ' : ''}${fmtWatts(power.now.watts)}`}
					note={
						power.now.reading ? `${power.now.reading}${power.now.lower_bound ? ' · lower bound' : ''}` : 'no reading'
					}
				/>
				<Tile
					label="Average draw"
					typical={typical?.used}
					value={fmtWatts(t.avg_w)}
					note={`over ${fmtDur(t.observed_seconds * 1000)} observed`}
				/>
				<Tile
					label="Idle before standby"
					typical={tail?.typical}
					value={tail ? fmtEnergy(tail.wh) : '—'}
					note={
						tail
							? `${fmtDur(tail.seconds * 1000)} awake with no IO before ${tail.periods} standby period${tail.periods === 1 ? '' : 's'}: the standby timer's cost`
							: 'needs minute-level busy data before a standby period'
					}
				/>
			</div>

			{caveats.length > 0 && (
				<ul className="sw-dd__caveats">
					{caveats.map(c => (
						<li key={c}>
							{CAVEAT_TEXT[c]}
							{c === 'unpriced_state' && t.unpriced.length > 0 ? ` (${t.unpriced.join(', ')})` : ''}
						</li>
					))}
				</ul>
			)}

			<span className="eyebrow sw-dd__subhead">Energy by drive state · {short}</span>
			<div className={`sw-table-wrap sw-dd__states-wrap${typicalRows ? ' is-estimated' : ''}`}>
				<table className="sw-table sw-table--stack sw-dd__states">
					<thead>
						<tr>
							<th>State</th>
							<th className="sw-table__num">Watts</th>
							<th className="sw-table__num">Time</th>
							<th className="sw-table__num">Energy</th>
							<th className="sw-table__num">Share</th>
						</tr>
					</thead>
					<tbody>
						{power.states.map(r => (
							<tr key={`${r.reading}|${r.priced_as}`} className={r.typical ? 'is-typical' : undefined}>
								<td data-label="State">
									<span
										className={`sw-dd__dot sw-dd__p--${r.priced_as === 'ACTIVE' || r.tier === 'spinning' ? 'awake' : r.tier === 'low_power' ? 'low_power' : 'standby'}`}
									/>
									{stateLabel(r)}
									{r.priced_as === current && r.priced_as !== 'ACTIVE' && <span className="sw-dd__tag">now</span>}
									{t.baseline?.state === r.priced_as && r.priced_as !== 'ACTIVE' && (
										<span className="sw-dd__tag">idle baseline</span>
									)}
								</td>
								<td className="sw-table__num sw-tnum" data-label="Watts">
									<span className="sw-dd__watts">
										{r.assumed && (
											<InfoPopover
												icon="(?)"
												label="Why this is a lower bound"
												dialogLabel="ACTIVE wattage"
												width={260}
												color="var(--warn)"
											>
												{NO_ACTIVE}
											</InfoPopover>
										)}
										{r.typical && (
											<InfoPopover
												icon="≈"
												label={`How ${r.priced_as} wattage is estimated`}
												dialogLabel={`${r.priced_as} estimate`}
												width={280}
											>
												{r.estimate_basis}
											</InfoPopover>
										)}
										<span className={r.typical ? 'sw-dd__est-num' : undefined}>
											{r.watts === null ? '—' : `${r.watts.toFixed(2)} W`}
										</span>
									</span>
									{r.estimate_source && <span className="sw-dd__estimate-source">{r.estimate_source}</span>}
								</td>
								<td className="sw-table__num sw-tnum" data-label="Time">
									{fmtDur(r.seconds * 1000)}
								</td>
								<td className={`sw-table__num sw-tnum${r.typical ? ' sw-dd__est-num' : ''}`} data-label="Energy">
									{fmtEnergy(r.wh)}
								</td>
								<td className="sw-table__num sw-tnum" data-label="Share">
									{r.wh === null || !totalWh ? '—' : fmtPct(r.wh / totalWh)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</div>
	);
}
