import { useState } from 'react';
import type { FleetPower } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { type DriveRange, fmtEnergy, fmtPct, rangeLabel } from './range';

const NO_POOL = '— no pool';

type Energy = { used: number; noStandby: number; saved: number; lowerBound: boolean; typical: boolean };
type Sums = Energy & { drives: number };

type SystemTotals = Sums & {
	unpriced: number;
	pools: (Sums & { pool: string })[];
};

const addTo = (s: Sums, energy: Energy) => {
	s.drives++;
	s.used += energy.used;
	s.noStandby += energy.noStandby;
	s.saved += energy.saved;
	s.lowerBound ||= energy.lowerBound;
	s.typical ||= energy.typical;
};

const emptySums = (): Sums => ({ drives: 0, used: 0, noStandby: 0, saved: 0, lowerBound: false, typical: false });

export function systemTotals(disks: Disk[], fleet: FleetPower): SystemTotals {
	const byId = new Map(disks.filter(d => d.present !== false).map(d => [d.id, d]));
	const total = emptySums();
	const pools = new Map<string, Sums & { pool: string }>();
	for (const d of fleet.drives) {
		const disk = byId.get(d.disk_id);
		const { used_wh: used, no_standby_wh: noStandby, saved_wh: saved, caveats } = d.totals;
		if (!disk || used === null || noStandby === null || saved === null) continue;
		const lowerBound = caveats.includes('busy_unmeasured') || caveats.includes('active_assumed_idle');
		const energy = { used, noStandby, saved, lowerBound, typical: d.typical };
		addTo(total, energy);
		const pool = disk.pool ?? NO_POOL;
		const p = pools.get(pool) ?? { pool, ...emptySums() };
		addTo(p, energy);
		pools.set(pool, p);
	}
	return {
		...total,
		unpriced: byId.size - total.drives,
		pools: [...pools.values()].sort((a, b) => b.saved - a.saved),
	};
}

function savingsPercent(energy: Energy): string | null {
	if (energy.noStandby <= 0) return null;
	const ratio = energy.saved / energy.noStandby;
	return energy.lowerBound && ratio > 0 ? `≤ ${Math.ceil(ratio * 100)}%` : fmtPct(ratio);
}

const estimatedEnergy = (wh: number, lowerBound: boolean) => (lowerBound ? '≥ ' : '') + fmtEnergy(wh);

const OPEN_KEY = 'sw.power.systemOpen';

function readOpen(fallback: boolean): boolean {
	try {
		const v = localStorage.getItem(OPEN_KEY);
		return v === null ? fallback : v === '1';
	} catch {
		return fallback;
	}
}

export function SystemPower({
	disks,
	fleet,
	range,
	estimate,
	defaultOpen = false,
}: {
	disks: Disk[];
	fleet: FleetPower;
	range: DriveRange;
	estimate: boolean;
	defaultOpen?: boolean;
}) {
	const [open, setOpenState] = useState(() => readOpen(defaultOpen));
	const setOpen = (v: boolean) => {
		setOpenState(v);
		try {
			localStorage.setItem(OPEN_KEY, v ? '1' : '0');
		} catch {}
	};
	const t = systemTotals(disks, fleet);
	const estimated = estimate && t.typical;
	const pct = savingsPercent(t);
	const benchmark = estimatedEnergy(t.noStandby, t.lowerBound);
	const used = estimatedEnergy(t.used, t.lowerBound);
	const scale = Math.max(t.noStandby, t.used, 1e-9);

	return (
		<section
			className={`sw-dd__detail sw-dd__section sw-dd__system${estimated ? ' is-estimated' : ''}${open ? '' : ' is-collapsed'}`}
			aria-label="System power"
		>
			<div className="sw-dd__section-head">
				<button
					type="button"
					className="sw-dd__collapse"
					aria-expanded={open}
					aria-controls={open ? 'sw-dd-system-body' : undefined}
					onClick={() => setOpen(!open)}
				>
					<span className="sw-dd__chevron" aria-hidden>
						▸
					</span>
					<span className="eyebrow">System power · {rangeLabel(range, fleet.from)}</span>
				</button>
				{open ? (
					<span className="sw-fg-3">
						{t.drives} present drive{t.drives === 1 ? '' : 's'} with power figures ·{' '}
						{estimated
							? 'includes typical-drive wattage where model data is missing'
							: 'estimated from recorded drive states and model-specific wattage'}
					</span>
				) : (
					t.drives > 0 && (
						<span className="sw-fg-3">
							<span className={`sw-dd__saved-text${estimated ? ' sw-dd__est-num' : ''}`}>{fmtEnergy(t.saved)}</span>{' '}
							saved by standby
							{pct !== null && ` · ${pct} below no-standby`}
						</span>
					)
				)}
			</div>

			{open && (
				<div id="sw-dd-system-body" className="sw-dd__system-body">
					{t.drives === 0 ? (
						<p className="sw-dd__para">
							No present drive has complete power figures for this period, so the system total is unknown.
						</p>
					) : (
						<>
							<div className="sw-dd__headline">
								<span className="sw-dd__big sw-dd__saved-text">{fmtEnergy(t.saved)}</span>
								<span>
									saved by drive standby
									{pct !== null && (
										<>
											{' · '}
											<b>{pct}</b> below the no-standby estimate
										</>
									)}
								</span>
							</div>

							<div
								className="sw-dd__bars"
								role="img"
								aria-label={`System no-standby estimate ${benchmark}, estimated use ${used}`}
							>
								<span className="sw-dd__bars-label">No-standby estimate</span>
								<div className="sw-dd__barrow">
									<span className="sw-dd__bar-est" style={{ width: `${(t.noStandby / scale) * 100}%` }} />
								</div>
								<span className="sw-dd__bars-value">{benchmark}</span>
								<span className="sw-dd__bars-label">Estimated use</span>
								<div className="sw-dd__barrow">
									<span className="sw-dd__bar-seg--awake" style={{ width: `${(t.used / scale) * 100}%` }} />
								</div>
								<span className="sw-dd__bars-value">{used}</span>
							</div>

							{t.pools.length > 1 && (
								<div className="sw-table-wrap sw-dd__states-wrap">
									<table className="sw-table sw-table--stack sw-dd__states">
										<thead>
											<tr>
												<th>Pool</th>
												<th className="sw-table__num">Drives</th>
												<th className="sw-table__num">Estimated use</th>
												<th className="sw-table__num">No standby</th>
												<th className="sw-table__num">Saved</th>
												<th className="sw-table__num">Below estimate</th>
											</tr>
										</thead>
										<tbody>
											{t.pools.map(p => {
												const est = estimate && p.typical ? ' sw-dd__est-num' : '';
												return (
													<tr key={p.pool}>
														<td data-label="Pool">{p.pool}</td>
														<td className="sw-table__num sw-tnum" data-label="Drives">
															{p.drives}
														</td>
														<td className={`sw-table__num sw-tnum${est}`} data-label="Estimated use">
															{estimatedEnergy(p.used, p.lowerBound)}
														</td>
														<td className={`sw-table__num sw-tnum${est}`} data-label="No standby">
															{estimatedEnergy(p.noStandby, p.lowerBound)}
														</td>
														<td className={`sw-table__num sw-tnum sw-dd__saved-text${est}`} data-label="Saved">
															{fmtEnergy(p.saved)}
														</td>
														<td className={`sw-table__num sw-tnum${est}`} data-label="Below estimate">
															{savingsPercent(p) ?? fmtPct(null)}
														</td>
													</tr>
												);
											})}
										</tbody>
									</table>
								</div>
							)}

							{(t.lowerBound || t.unpriced > 0) && (
								<ul className="sw-dd__caveats">
									{t.lowerBound && (
										<li>Some awake time is priced at idle, so usage and no-standby energy are lower bounds.</li>
									)}
									{t.unpriced > 0 && (
										<li>
											{t.unpriced} drive{t.unpriced === 1 ? '' : 's'} without complete power figures{' '}
											{t.unpriced === 1 ? 'is' : 'are'} left out of the energy totals.
										</li>
									)}
								</ul>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
}
