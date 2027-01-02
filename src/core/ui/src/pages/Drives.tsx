import { type ReactNode, useCallback, useEffect, useMemo } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router';
import type { FleetPower, FleetPowerDrive, InspectionDisk } from '@spinwatch/shared';
import { api } from '../api';
import type { Disk } from '../api';
import { useStore } from '../store';
import { useNow } from '../hooks/useNow';
import { FleetStrip } from '../components/drives/FleetStrip';
import { DriveHead } from '../components/drives/DriveHead';
import { InvalidDates, RangeControls } from '../components/drives/RangeControls';
import { DriveTimeline } from '../components/drives/DriveTimeline';
import { getDriveActivity } from '../components/drives/activity';
import { PowerSection } from '../components/drives/PowerSection';
import { SystemPower } from '../components/drives/SystemPower';
import { IoAttribution } from '../components/drives/IoAttribution';
import { AlertsPanel, IdentityPanel, InspectionPanel, PowerConfigPanel } from '../components/drives/DrivePanels';
import {
	dateKey,
	fmtEnergy,
	powerPath,
	presetRange,
	RANGE_PARAMS,
	rangeLabel,
	rangeQuery,
	rangeShort,
	shiftDate,
} from '../components/drives/range';
import '../components/drives/drives.css';
import { RequestError } from '../components/ui/RequestError';
import { useBrowserPref } from '../hooks/useBrowserPref';
import { dateSearch, useRangeParams } from '../hooks/useRangeParams';
import { useRequest } from '../hooks/useRequest';
import { useWakeCorrections } from '../hooks/useWakeCorrections';

const REFRESH_MS = 60_000;
const INSPECTION_MS = 5 * 60_000;

// A state SSE delivered while the fetch was in flight is newer than the fetched row.
function newerState(fetched: Disk, live: Disk | undefined): Disk {
	if (!live || (live.last_state_change ?? 0) <= (fetched.last_state_change ?? 0)) return fetched;
	const { current_raw_state, current_tier, last_state_change, last_seen_at, present } = live;
	return { ...fetched, current_raw_state, current_tier, last_state_change, last_seen_at, present };
}

function sum(xs: (number | null)[]): { value: number; missing: number } {
	return xs.reduce<{ value: number; missing: number }>(
		(acc, v) => (v === null ? { ...acc, missing: acc.missing + 1 } : { ...acc, value: acc.value + v }),
		{ value: 0, missing: 0 },
	);
}

function splitUnit(text: string): [string, string | undefined] {
	const i = text.lastIndexOf(' ');
	return i < 0 ? [text, undefined] : [text.slice(0, i), text.slice(i + 1)];
}

function Pill({
	label,
	value,
	unit,
	className,
	title,
}: {
	label: string;
	value: string;
	unit?: ReactNode;
	className?: string;
	title?: string;
}) {
	return (
		<div className="sw-statpill" title={title}>
			<div className="eyebrow">{label}</div>
			<div className="sw-statpill-val">
				<span className={`sw-num${className ? ` ${className}` : ''}`}>{value}</span>
				{unit && <span className="sw-unit">{unit}</span>}
			</div>
		</div>
	);
}

function FleetSummary({ disks, fleet, rangeName }: { disks: Disk[]; fleet: FleetPower | null; rangeName: string }) {
	const present = disks.filter(d => d.present !== false);
	const ids = new Set(present.map(d => d.id));
	const drives = (fleet?.drives ?? []).filter(d => ids.has(d.disk_id));
	const watts = sum(drives.map(d => d.now.watts));
	const used = sum(drives.map(d => d.totals.used_wh));
	const saved = sum(drives.map(d => d.totals.saved_wh));
	const spinning = present.filter(d => d.current_tier === 'spinning' || d.current_tier === 'low_power').length;
	const none = (x: { missing: number }) => !fleet || x.missing === drives.length;
	const partial = (n: number) =>
		n > 0 ? `${n} drive${n === 1 ? '' : 's'} without power figures are left out` : undefined;
	const of = (x: { missing: number }) =>
		x.missing && !none(x) ? ` · ${drives.length - x.missing} of ${drives.length} drives` : '';
	const est = (typical: boolean) => (typical ? 'sw-dd__est-num' : undefined);
	const [usedValue, usedUnit] = none(used) ? ['—'] : splitUnit(fmtEnergy(used.value));
	const [savedValue, savedUnit] = none(saved) ? ['—'] : splitUnit(fmtEnergy(saved.value));
	return (
		<div className="sw-stat-row sw-dd__stats" role="group" aria-label="All drives summary">
			<Pill label="Spinning now" value={`${spinning} / ${present.length}`} unit="drives" />
			<Pill
				label="Draw now"
				value={none(watts) ? '—' : watts.value.toFixed(1)}
				unit={none(watts) ? undefined : `W${of(watts)}`}
				className={est(drives.some(d => d.now.typical))}
				title={partial(watts.missing)}
			/>
			<Pill
				label={`Used · ${rangeName}`}
				value={usedValue}
				unit={usedUnit && usedUnit + of(used)}
				className={est(drives.some(d => d.totals.typical?.used))}
				title={partial(used.missing)}
			/>
			<Pill
				label={`Standby saved · ${rangeName}`}
				value={savedValue}
				unit={savedUnit && savedUnit + of(saved)}
				className={`sw-num--ok${drives.some(d => d.totals.typical?.saved) ? ' sw-dd__est-num' : ''}`}
				title={partial(saved.missing)}
			/>
		</div>
	);
}

function PageHeading({ id, title, children }: { id: string; title: string; children: ReactNode }) {
	return (
		<div className="sw-dd__heading">
			<h2 id={id} className="eyebrow">
				{title}
			</h2>
			<span className="sw-dd__heading-meta">{children}</span>
		</div>
	);
}

function EstimateSwitch({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
	return (
		<div className="sw-dd__est">
			<button
				type="button"
				role="switch"
				aria-checked={on}
				aria-label="Estimate mode"
				aria-describedby="sw-dd-est-desc"
				className="sw-dd__est-switch"
				onClick={() => onChange(!on)}
			>
				<span className="sw-dd__est-track" aria-hidden>
					<span className="sw-dd__est-thumb" />
				</span>
				<span className="sw-dd__est-name">
					Estimate<span className="sw-dd__est-tail"> mode</span>
				</span>
				<span className="sw-dd__est-state">{on ? 'On' : 'Off'}</span>
			</button>
			<span id="sw-dd-est-desc" className="sw-dd__est-desc">
				{on
					? 'Missing wattage filled with typical-drive figures; numbers using them are in italics.'
					: 'Datasheet wattage only. Turn on to fill missing states with typical-drive figures.'}
			</span>
		</div>
	);
}

export function LegacyPowerRedirect() {
	const { id } = useParams();
	const { hash, search } = useLocation();
	const next = new URLSearchParams(search);
	if (next.has('range')) next.set('range', RANGE_PARAMS[presetRange(next.get('range'))]);
	return <Navigate replace to={{ pathname: powerPath(id), search: next.toString(), hash }} />;
}

export default function Drives() {
	const { id } = useParams();
	const navigate = useNavigate();
	const tick = useNow(REFRESH_MS);
	const nowSec = Math.floor(tick / 1000);
	const rangeParams = useRangeParams('power', nowSec);
	const { search, setSearch, fixed, range, invalidDates, rangeKey } = rangeParams;
	const [rememberedEstimate, rememberEstimate] = useBrowserPref('estimate', raw => raw === true);
	const estimate = search.has('estimate') ? search.get('estimate') === '1' : rememberedEstimate;
	// Long ranges recompute whole histories. Completed date ranges keep their last request.
	const refreshSec = range === 'day' ? nowSec : Math.floor(nowSec / 600) * 600;
	const fetchSec = fixed ? (fixed.to <= nowSec ? fixed.to : Math.max(fixed.from + 1, refreshSec)) : refreshSec;
	const query = useMemo(() => rangeQuery(range, fetchSec, fixed), [range, fetchSec, fixed]);
	const { from, to } = query;

	const diskList = useRequest(api.getDisks);
	const order = diskList.data;
	const live = useStore(s => s.drives);
	const alerts = useStore(s => s.alerts);
	const inspectionRequest = useRequest(api.getInspection, { interval: INSPECTION_MS });
	const inspection = inspectionRequest.data;

	useEffect(() => {
		if (!order) return;
		const store = useStore.getState();
		store.setDrives(order.map(d => newerState(d, store.drives[d.id])));
	}, [order]);

	const disks = useMemo(() => (order ?? []).map(d => live[d.id] ?? d), [order, live]);
	const current = (id === undefined ? disks[0] : disks.find(d => d.id === Number(id))) ?? null;
	const currentId = current?.id ?? null;

	const readFleet = useCallback(
		(signal: AbortSignal) =>
			invalidDates
				? Promise.resolve(null)
				: api.getFleetPower({ from, to, ...(estimate ? { estimate: '1' } : {}) }, signal),
		[from, to, estimate, invalidDates],
	);
	const fleetRequest = useRequest(readFleet, { key: [rangeKey, estimate].join(':'), revision: fetchSec });
	const fleet = fleetRequest.data ?? null;

	const readPower = useCallback(
		(signal: AbortSignal) =>
			currentId === null || invalidDates
				? Promise.resolve(null)
				: api.getDrivePower(currentId, { ...query, ...(estimate ? { estimate: '1' } : {}) }, signal),
		[currentId, query, estimate, invalidDates],
	);
	const powerRequest = useRequest(readPower, { key: [currentId, rangeKey, estimate].join(':'), revision: fetchSec });
	const power = powerRequest.data?.disk_id === currentId ? powerRequest.data : null;
	// A cached power response can outlive the drive's last sighting.
	const shown =
		power && current?.present === false
			? { ...power, now: { reading: null, watts: null, since: null, lower_bound: false } }
			: power;
	const liveDrivesStale = useStore(s => s.drivesError !== null);

	const corrections = useWakeCorrections(
		wake =>
			wake.woken_at >= Number(from) &&
			wake.woken_at < Number(to) &&
			(wake.pool === current?.pool || wake.disks.some(d => d.disk_id === currentId)),
	);
	const dayRevision = `${fetchSec}:${corrections.revision}`;
	// The events API includes its upper bound. The other power windows end before it.
	const readWakes = useCallback(
		(signal: AbortSignal) =>
			currentId === null || range !== 'day' || invalidDates
				? Promise.resolve(null)
				: api.getEvents({ disk_id: currentId, from: Number(from), to: Number(to) - 1, limit: 500 }, signal),
		[currentId, range, from, to, invalidDates],
	);
	const wakesRequest = useRequest(readWakes, { key: [currentId, rangeKey].join(':'), revision: dayRevision });

	const readActivity = useCallback(
		(signal: AbortSignal) =>
			currentId === null || range !== 'day' || invalidDates
				? Promise.resolve(null)
				: getDriveActivity(currentId, { from: Number(from), to: Number(to) }, signal),
		[currentId, range, from, to, invalidDates],
	);
	const activityRequest = useRequest(readActivity, {
		key: JSON.stringify([currentId, rangeKey]),
		revision: dayRevision,
	});

	const readDisk = useCallback(
		() => (currentId === null ? Promise.resolve(null) : api.getDisk(currentId)),
		[currentId],
	);
	const diskDetail = useRequest(readDisk);
	const createdAt = (diskDetail.data as (Disk & { created_at?: number }) | null | undefined)?.created_at ?? null;

	const fleetById = useMemo(
		() => new Map<number, FleetPowerDrive>((fleet?.drives ?? []).map(d => [d.disk_id, d])),
		[fleet],
	);

	const setEstimate = (on: boolean) => {
		rememberEstimate(on);
		const next = new URLSearchParams(search);
		next.set('estimate', on ? '1' : '0');
		setSearch(next, { replace: true });
	};
	const controls = (
		<RangeControls params={rangeParams} className={estimate ? 'is-estimate' : undefined}>
			<EstimateSwitch on={estimate} onChange={setEstimate} />
		</RangeControls>
	);

	if (!order && diskList.error)
		return (
			<>
				{controls}
				<RequestError retry={diskList.retry} pending={diskList.pending}>
					Could not load drives.
				</RequestError>
			</>
		);
	if (!order)
		return (
			<>
				{controls}
				<div className="loading">Loading…</div>
			</>
		);
	if (disks.length === 0)
		return (
			<>
				{controls}
				<div className="sw-sysempty">
					{id === undefined ? 'No monitored drives yet.' : 'The drive in this link is unavailable.'}
				</div>
			</>
		);

	if (invalidDates)
		return (
			<>
				{controls}
				<div className="sw-dd">
					<InvalidDates />
				</div>
			</>
		);

	const select = (id: number) => navigate({ pathname: powerPath(id), search: search.toString() });
	const dayLink = (seconds: number) => {
		const day = dateKey(seconds);
		return `${powerPath(currentId ?? undefined)}?${dateSearch(search, day, shiftDate(day, 1))}`;
	};
	// undefined while loading; null when the inspection does not list the drive.
	const inspected: InspectionDisk | null | undefined = inspection
		? (inspection.pools.flatMap(p => p.disks).find(d => d.disk_id === currentId) ?? null)
		: undefined;
	const driveAlerts = Object.values(alerts).filter(a => a.disk_id === currentId);

	return (
		<>
			{controls}
			<div className="sw-dd">
				{liveDrivesStale && !diskList.error && (
					<RequestError retry={() => void useStore.getState().loadDrives()} stale>
						Could not refresh live drive states.
					</RequestError>
				)}
				{diskList.error && (
					<RequestError retry={diskList.retry} pending={diskList.pending} stale>
						Could not refresh drives.
					</RequestError>
				)}

				<section className="sw-dd__group" aria-labelledby="sw-dd-all">
					<PageHeading
						id="sw-dd-all"
						title={`All drives · ${fixed?.label ?? (fleet ? rangeLabel(range, fleet.from) : rangeShort(range))}`}
					>
						Power drawn by the hard drives SpinWatch monitors, not the whole NAS
					</PageHeading>
					{fleetRequest.error && (
						<RequestError retry={fleetRequest.retry} pending={fleetRequest.pending} stale={!!fleet}>
							Could not load fleet power history.
						</RequestError>
					)}
					<FleetSummary disks={disks} fleet={fleet} rangeName={fixed?.label ?? rangeShort(range)} />
					{fleet && <SystemPower disks={disks} fleet={fleet} />}
				</section>

				<section className="sw-dd__group" aria-labelledby="sw-dd-each">
					<PageHeading id="sw-dd-each" title="Per drive">
						Select a drive for its timeline, power and settings
					</PageHeading>
					<FleetStrip disks={disks} power={fleetById} selected={currentId} onSelect={select} />
					{current ? (
						<section className="sw-dd__detail" aria-label="Selected drive">
							<DriveHead disk={current} now={shown?.now ?? null} nowSec={nowSec} />
							{powerRequest.error && (
								<RequestError retry={powerRequest.retry} pending={powerRequest.pending} stale={!!shown}>
									Could not load drive power history.
								</RequestError>
							)}
							{wakesRequest.error && (
								<RequestError retry={wakesRequest.retry} pending={wakesRequest.pending} stale={!!wakesRequest.data}>
									Could not load drive wake events.
								</RequestError>
							)}
							{activityRequest.error && (
								<RequestError
									retry={activityRequest.retry}
									pending={activityRequest.pending}
									stale={!!activityRequest.data}
								>
									Could not load pool activity.
								</RequestError>
							)}
							{shown ? (
								<DriveTimeline
									key={`chart:${currentId}:${rangeKey}`}
									power={shown}
									range={range}
									windowLabel={fixed?.label}
									dayLink={range === 'month' || range === 'year' ? dayLink : undefined}
									wakes={wakesRequest.data ?? null}
									activity={activityRequest.data ?? (activityRequest.error ? [] : null)}
									unsupported={current.current_tier === 'unsupported'}
								/>
							) : (
								!powerRequest.error && <div className="sw-dd__loading">Loading…</div>
							)}
							{shown && <PowerSection power={shown} range={range} windowLabel={fixed?.label} />}
							<IoAttribution
								key={`io:${current.id}:${rangeKey}`}
								diskId={current.id}
								range={range}
								nowSec={fetchSec}
								window={fixed}
							/>
							{inspectionRequest.error && (
								<RequestError retry={inspectionRequest.retry} pending={inspectionRequest.pending} stale={!!inspection}>
									Could not load sleep inspection.
								</RequestError>
							)}
							{diskDetail.error && (
								<RequestError retry={diskDetail.retry} pending={diskDetail.pending}>
									Could not load drive details.
								</RequestError>
							)}
							<div className="sw-dd__panels">
								<InspectionPanel inspection={inspected} disk={current} />
								<div className="sw-dd__panels-side">
									<PowerConfigPanel inspection={inspected} />
									<IdentityPanel disk={current} createdAt={createdAt} />
									<AlertsPanel alerts={driveAlerts} inspection={inspected} />
								</div>
							</div>
						</section>
					) : (
						<p role="status">The drive in this link is unavailable. Select a monitored drive to view its history.</p>
					)}
				</section>
			</div>
		</>
	);
}
