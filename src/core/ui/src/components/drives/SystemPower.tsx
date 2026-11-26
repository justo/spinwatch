import { useState } from 'react';
import type { FleetPower, FleetPowerDrive, PowerBin } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { EstimatedBadge } from './EstimatedBadge';
import { miniDrawPaths } from './geometry';
import { type DriveRange, fmtEnergy, fmtPct, fmtWatts, rangeLabel, rangeShort } from './range';

const CHART_H = 64;
const NO_POOL = '— no pool';

type Sums = { drives: number; used: number; noStandby: number; saved: number };

export type SystemTotals = Sums & {
	unpriced: number;
	standbySeconds: number;
	observedSeconds: number;
	wakes: number;
	nowW: number | null;
	nowLowerBound: boolean;
	typical: boolean;
	pools: (Sums & { pool: string })[];
	day: PowerBin[];
};

// Only drives with all three figures are summed, so no-standby = actual + saved holds for the system.
const priced = (d: FleetPowerDrive) =>
	d.totals.used_wh !== null && d.totals.saved_wh !== null && d.totals.no_standby_wh !== null;

const addTo = (s: Sums, d: FleetPowerDrive) => {
	s.drives++;
	s.used += d.totals.used_wh!;
	s.noStandby += d.totals.no_standby_wh!;
	s.saved += d.totals.saved_wh!;
};

const plus = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

// Hourly bins share edges across drives (the server builds one set), so draw adds up per index.
function sumDays(drives: FleetPowerDrive[]): PowerBin[] {
	const out: PowerBin[] = [];
	for (const d of drives) {
		d.day.forEach((b, i) => {
			const o = out[i];
			if (!o) out[i] = { ...b, seconds: { ...b.seconds }, by_state: {} };
			else {
				o.avg_w = plus(o.avg_w, b.avg_w);
				o.no_standby_avg_w = plus(o.no_standby_avg_w, b.no_standby_avg_w);
				o.used_wh = plus(o.used_wh, b.used_wh);
				o.no_standby_wh = plus(o.no_standby_wh, b.no_standby_wh);
				o.wakes += b.wakes;
			}
		});
	}
	return out;
}

export function systemTotals(disks: Disk[], fleet: FleetPower): SystemTotals {
	const byId = new Map(disks.filter(d => d.present !== false).map(d => [d.id, d]));
	const drives = fleet.drives.filter(d => byId.has(d.disk_id));
	const ok = drives.filter(priced);
	const total: Sums = { drives: 0, used: 0, noStandby: 0, saved: 0 };
	const pools = new Map<string, Sums & { pool: string }>();
	for (const d of ok) {
		addTo(total, d);
		const pool = byId.get(d.disk_id)?.pool ?? NO_POOL;
		const p = pools.get(pool) ?? { pool, drives: 0, used: 0, noStandby: 0, saved: 0 };
		addTo(p, d);
		pools.set(pool, p);
	}
	const now = drives.filter(d => d.now.watts !== null);
	return {
		...total,
		unpriced: byId.size - ok.length,
		standbySeconds: drives.reduce((s, d) => s + d.totals.standby_seconds, 0),
		observedSeconds: drives.reduce((s, d) => s + d.totals.observed_seconds, 0),
		wakes: drives.reduce((s, d) => s + d.totals.wakes, 0),
		nowW: now.length ? now.reduce((s, d) => s + d.now.watts!, 0) : null,
		typical: drives.some(d => d.typical),
		nowLowerBound: now.length > 0 && (now.length < byId.size || now.some(d => d.now.lower_bound)),
		pools: [...pools.values()].sort((a, b) => b.saved - a.saved),
		day: sumDays(ok),
	};
}

const below = (s: Sums) => (s.noStandby > 0 ? s.saved / s.noStandby : null);

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
	return (
		<div className="sw-dd__tilestat">
			<span className="eyebrow">{label}</span>
			<span className="sw-dd__tilestat-value">{value}</span>
			<span className="sw-dd__tilestat-note">{note}</span>
		</div>
	);
}

function DayChart({ bins }: { bins: PowerBin[] }) {
	const { trace, saved } = miniDrawPaths(bins, CHART_H);
	const peak = Math.max(0, ...bins.flatMap(b => [b.avg_w ?? 0, b.no_standby_avg_w ?? 0]));
	return (
		<div className="sw-dd__syschart">
			<div className="sw-dd__syschart-head">
				<span className="eyebrow">Drive draw estimates · last 24 h, hourly</span>
				<span className="sw-fg-3">
					<span className="sw-dd__key sw-dd__key--trace" /> draw <span className="sw-dd__key sw-dd__key--saved" /> saved
					by standby · peak {fmtWatts(peak)}
				</span>
			</div>
			<svg
				className="sw-dd__mini"
				viewBox={`0 0 ${Math.max(1, bins.length)} ${CHART_H}`}
				preserveAspectRatio="none"
				height={CHART_H}
				role="img"
				aria-label="Estimated draw from drives with power figures over the last 24 hours, with standby savings"
			>
				<path className="sw-dd__saved" d={saved} />
				<path className="sw-dd__trace" d={trace} />
			</svg>
			<div className="sw-dd__syschart-axis sw-fg-3">
				<span>24 h ago</span>
				<span>now</span>
			</div>
		</div>
	);
}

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
	const short = rangeShort(range);
	const pct = below(t);
	const scale = Math.max(t.noStandby, t.used, 1e-9);
	const hours = (fleet.to - fleet.from) / 3600;
	const avgSavedW = hours > 0 ? t.saved / hours : null;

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
				{estimated && <EstimatedBadge />}
				{open ? (
					<span className="sw-fg-3">
						{t.drives} present drive{t.drives === 1 ? '' : 's'} with power figures ·{' '}
						{estimated
							? 'includes typical-drive wattage where model data is missing'
							: 'estimated from model-specific wattage'}
					</span>
				) : (
					t.drives > 0 && (
						<span className="sw-fg-3">
							<span className="sw-dd__saved-text">{fmtEnergy(t.saved)}</span> saved by standby
							{pct !== null && ` · ${fmtPct(pct)} below no-standby`}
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
									saved by drive standby · {short}
									{pct !== null && (
										<>
											{' · '}
											<b>{fmtPct(pct)}</b> below the no-standby estimate
										</>
									)}
								</span>
							</div>

							<div
								className="sw-dd__bars"
								role="img"
								aria-label={`System no-standby estimate ${fmtEnergy(t.noStandby)}, actual ${fmtEnergy(t.used)}`}
							>
								<span className="sw-dd__bars-label">No-standby estimate</span>
								<div className="sw-dd__barrow">
									<span className="sw-dd__bar-est" style={{ width: `${(t.noStandby / scale) * 100}%` }} />
								</div>
								<span className="sw-dd__bars-value">{fmtEnergy(t.noStandby)}</span>
								<span className="sw-dd__bars-label">Actual</span>
								<div className="sw-dd__barrow">
									<span className="sw-dd__bar-seg--awake" style={{ width: `${(t.used / scale) * 100}%` }} />
								</div>
								<span className="sw-dd__bars-value">{fmtEnergy(t.used)}</span>
							</div>

							<div className="sw-dd__tilestats">
								<Tile
									label="Draw now"
									value={`${t.nowLowerBound && t.nowW !== null ? '≥ ' : ''}${fmtWatts(t.nowW)}`}
									note="all present drives"
								/>
								<Tile
									label="Average saving"
									value={fmtWatts(avgSavedW)}
									note={
										avgSavedW === null
											? 'no elapsed time'
											: `over the selected period · ≈ ${fmtEnergy(avgSavedW * 24 * 365)} a year at this rate`
									}
								/>
								<Tile
									label="Time in standby"
									value={fmtPct(t.observedSeconds > 0 ? t.standbySeconds / t.observedSeconds : null)}
									note={`of observed drive-hours · ${t.wakes} wake${t.wakes === 1 ? '' : 's'} · ${short}`}
								/>
							</div>

							{t.day.length > 0 && <DayChart bins={t.day} />}

							{t.pools.length > 1 && (
								<div className="sw-table-wrap">
									<table className="sw-table sw-table--stack sw-dd__states">
										<thead>
											<tr>
												<th>Pool</th>
												<th className="sw-table__num">Drives</th>
												<th className="sw-table__num">Actual</th>
												<th className="sw-table__num">No standby</th>
												<th className="sw-table__num">Saved</th>
												<th className="sw-table__num">Below estimate</th>
												<th className="sw-table__num">Share of saving</th>
											</tr>
										</thead>
										<tbody>
											{t.pools.map(p => (
												<tr key={p.pool}>
													<td data-label="Pool">{p.pool}</td>
													<td className="sw-table__num sw-tnum" data-label="Drives">
														{p.drives}
													</td>
													<td className="sw-table__num sw-tnum" data-label="Actual">
														{fmtEnergy(p.used)}
													</td>
													<td className="sw-table__num sw-tnum" data-label="No standby">
														{fmtEnergy(p.noStandby)}
													</td>
													<td className="sw-table__num sw-tnum sw-dd__saved-text" data-label="Saved">
														{fmtEnergy(p.saved)}
													</td>
													<td className="sw-table__num sw-tnum" data-label="Below estimate">
														{fmtPct(below(p))}
													</td>
													<td className="sw-table__num sw-tnum" data-label="Share of saving">
														{fmtPct(t.saved > 0 ? p.saved / t.saved : null)}
													</td>
												</tr>
											))}
										</tbody>
									</table>
								</div>
							)}

							{t.unpriced > 0 && (
								<ul className="sw-dd__caveats">
									<li>
										{t.unpriced} drive{t.unpriced === 1 ? '' : 's'} without complete power figures{' '}
										{t.unpriced === 1 ? 'is' : 'are'} left out of the energy totals.
									</li>
								</ul>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
}
