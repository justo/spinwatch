import { type ReactNode, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import type { DrivePower, FleetPower, FleetPowerDrive, InspectionDisk, SleepInspection } from '@spinwatch/shared';
import { api } from '../api';
import type { ActivityItemDTO, Disk, WakeEvent } from '../api';
import { useStore } from '../store';
import { useNow } from '../hooks/useNow';
import { FleetStrip } from '../components/drives/FleetStrip';
import { DriveHead } from '../components/drives/DriveHead';
import { DriveTimeline } from '../components/drives/DriveTimeline';
import { PowerSection } from '../components/drives/PowerSection';
import { SystemPower } from '../components/drives/SystemPower';
import { IoAttribution } from '../components/drives/IoAttribution';
import {
	AlertsPanel,
	IdentityPanel,
	InspectionPanel,
	NotesPanel,
	PowerConfigPanel,
} from '../components/drives/DrivePanels';
import {
	type DriveRange,
	fleetQuery,
	fmtEnergy,
	isRange,
	RANGES,
	rangeLabel,
	rangeQuery,
	rangeShort,
} from '../components/drives/range';
import '../components/drives/drives.css';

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

function FleetSummary({ disks, fleet, range }: { disks: Disk[]; fleet: FleetPower | null; range: DriveRange }) {
	// A missing drive draws nothing now and its totals are history; leave it out.
	const absent = new Set(disks.filter(d => d.present === false).map(d => d.id));
	const drives = (fleet?.drives ?? []).filter(d => !absent.has(d.disk_id));
	const watts = sum(drives.map(d => d.now.watts));
	const used = sum(drives.map(d => d.totals.used_wh));
	const saved = sum(drives.map(d => d.totals.saved_wh));
	const missing = disks.filter(d => d.present === false).length;
	const spinning = disks.filter(
		d => d.present !== false && (d.current_tier === 'spinning' || d.current_tier === 'low_power'),
	).length;
	const none = (x: { missing: number }) => !fleet || x.missing === drives.length;
	const partial = (n: number) =>
		n > 0 ? `${n} drive${n === 1 ? '' : 's'} without power figures are left out` : undefined;
	return (
		<div className="sw-dd__summary" role="group" aria-label="All drives summary">
			<span>
				<b>{disks.length}</b> drives
				{missing > 0 && (
					<>
						{' · '}
						<b className="sw-dd__warm">{missing}</b> missing
					</>
				)}
			</span>
			<span title={partial(watts.missing)}>
				<b className={drives.some(d => d.now.typical) ? 'sw-dd__est-num' : undefined}>
					{none(watts) ? '—' : `${watts.value.toFixed(1)} W`}
				</b>{' '}
				now{watts.missing && !none(watts) ? '*' : ''}
			</span>
			<span title={partial(used.missing)}>
				<b className={drives.some(d => d.totals.typical?.used) ? 'sw-dd__est-num' : undefined}>
					{none(used) ? '—' : fmtEnergy(used.value)}
				</b>{' '}
				used · {rangeShort(range)}
				{used.missing && !none(used) ? '*' : ''}
			</span>
			<span title={partial(saved.missing)}>
				<b className={`sw-dd__saved-text${drives.some(d => d.totals.typical?.saved) ? ' sw-dd__est-num' : ''}`}>
					{none(saved) ? '—' : fmtEnergy(saved.value)}
				</b>{' '}
				saved by standby
				{saved.missing && !none(saved) ? '*' : ''}
			</span>
			<span>
				<b className="sw-dd__warm">{spinning}</b> spinning
			</span>
		</div>
	);
}

function PageHeading({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="sw-dd__heading">
			<h2 className="eyebrow">{title}</h2>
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

export default function Drives() {
	const params = useParams();
	const [search, setSearch] = useSearchParams();
	const navigate = useNavigate();
	const range: DriveRange = isRange(search.get('range')) ? (search.get('range') as DriveRange) : 'day';
	const estimate = search.get('estimate') === '1';
	const tick = useNow(REFRESH_MS);
	const nowSec = Math.floor(tick / 1000);
	// Every range but Day recomputes whole histories, so it refreshes every 10 minutes, not every minute.
	const fetchSec = range === 'day' ? nowSec : Math.floor(nowSec / 600) * 600;

	const [order, setOrder] = useState<Disk[]>([]);
	// The shell's slot under the topbar; on a first page load it mounts in the same commit, so look again before paint.
	const [subbar, setSubbar] = useState(() => document.getElementById('sw-subbar'));
	useLayoutEffect(() => {
		if (!subbar) setSubbar(document.getElementById('sw-subbar'));
	}, [subbar]);
	const [loading, setLoading] = useState(true);
	const live = useStore(s => s.drives);
	const [fleetResult, setFleet] = useState<{ range: DriveRange; estimate: boolean; data: FleetPower } | null>(null);
	const [powerResult, setPower] = useState<{ estimate: boolean; data: DrivePower } | null>(null);
	const fleet = fleetResult?.range === range && fleetResult.estimate === estimate ? fleetResult.data : null;
	const power = powerResult?.estimate === estimate ? powerResult.data : null;
	const [wakes, setWakes] = useState<WakeEvent[] | null>(null);
	const [activity, setActivity] = useState<ActivityItemDTO[] | null>(null);
	const [inspection, setInspection] = useState<SleepInspection | null>(null);
	const [createdAt, setCreatedAt] = useState<number | null>(null);
	const inspectionTick = useNow(INSPECTION_MS);
	const alerts = useStore(s => s.alerts);

	useEffect(() => {
		api
			.getDisks()
			.then(fetched => {
				const store = useStore.getState();
				store.setDrives(fetched.map(d => newerState(d, store.drives[d.id])));
				setOrder(fetched);
			})
			.catch(() => {})
			.finally(() => setLoading(false));
	}, []);

	const disks = useMemo(() => order.map(d => live[d.id] ?? d), [order, live]);
	const requested = Number(params.id);
	const current = disks.find(d => d.id === requested) ?? disks[0] ?? null;
	const currentId = current?.id ?? null;
	const currentPool = current?.pool ?? null;

	useEffect(() => {
		const ctl = new AbortController();
		api
			.getFleetPower({ ...fleetQuery(range, fetchSec), ...(estimate ? { estimate: '1' } : {}) }, ctl.signal)
			.then(data => {
				if (!ctl.signal.aborted) setFleet({ range, estimate, data });
			})
			.catch(() => {});
		return () => ctl.abort();
	}, [range, fetchSec, estimate]);

	// Clear what belongs to another drive or range as soon as the selection moves.
	// Declared before the fetch below, so a value it sets at once (no pool) stays set.
	useEffect(() => {
		setPower(null);
		setWakes(null);
		setActivity(null);
	}, [currentId, range]);

	useEffect(() => {
		if (currentId === null) return;
		const ctl = new AbortController();
		api
			.getDrivePower(currentId, { ...rangeQuery(range, fetchSec), ...(estimate ? { estimate: '1' } : {}) }, ctl.signal)
			.then(data => {
				if (!ctl.signal.aborted) setPower({ estimate, data });
			})
			.catch(() => {});
		return () => ctl.abort();
	}, [currentId, range, fetchSec, estimate]);

	useEffect(() => {
		if (currentId === null) return;
		const ctl = new AbortController();
		if (range === 'day') {
			const from = fetchSec - 86_400;
			api
				.getEvents({ disk_id: currentId, from, to: fetchSec, limit: 500 }, ctl.signal)
				.then(setWakes)
				.catch(() => {});
			if (currentPool) {
				api
					.getActivity({ pool: currentPool, from, to: fetchSec }, ctl.signal)
					.then(setActivity)
					.catch(() => {});
			} else setActivity([]);
		}
		return () => ctl.abort();
	}, [currentId, currentPool, range, fetchSec]);

	useEffect(() => {
		api
			.getInspection()
			.then(setInspection)
			.catch(() => {});
	}, [inspectionTick]);

	useEffect(() => {
		if (currentId === null) return;
		let stale = false;
		setCreatedAt(null);
		api
			.getDisk(currentId)
			.then(d => {
				if (!stale) setCreatedAt((d as Disk & { created_at?: number }).created_at ?? null);
			})
			.catch(() => {});
		return () => {
			stale = true;
		};
	}, [currentId]);

	const fleetById = useMemo(
		() => new Map<number, FleetPowerDrive>((fleet?.drives ?? []).map(d => [d.disk_id, d])),
		[fleet],
	);

	const setRange = (r: DriveRange) => {
		const next = new URLSearchParams(search);
		if (r === 'day') next.delete('range');
		else next.set('range', r);
		setSearch(next, { replace: true });
	};
	const setEstimate = (on: boolean) => {
		const next = new URLSearchParams(search);
		if (on) next.set('estimate', '1');
		else next.delete('estimate');
		setSearch(next, { replace: true });
	};
	const controls = (
		<div className={`sw-dd__controls${estimate ? ' is-estimate' : ''}`}>
			<EstimateSwitch on={estimate} onChange={setEstimate} />
			<div className="sw-dd__range" role="radiogroup" aria-label="Time range for this page">
				{RANGES.map(r => (
					<button
						key={r.key}
						type="button"
						role="radio"
						aria-checked={r.key === range}
						className={r.key === range ? 'is-on' : undefined}
						onClick={() => setRange(r.key)}
					>
						{r.label}
					</button>
				))}
			</div>
		</div>
	);
	const pinned = subbar ? createPortal(controls, subbar) : null;

	if (loading)
		return (
			<>
				{pinned}
				<div className="loading">Loading…</div>
			</>
		);
	if (disks.length === 0)
		return (
			<>
				{pinned}
				<div className="sw-sysempty">No monitored drives yet.</div>
			</>
		);

	const select = (id: number) => navigate({ pathname: `/drives/${id}`, search: search.toString() });
	const shown = power && power.disk_id === currentId ? power : null;
	// undefined while loading; null when the inspection does not list the drive.
	const inspected: InspectionDisk | null | undefined = inspection
		? (inspection.pools.flatMap(p => p.disks).find(d => d.disk_id === currentId) ?? null)
		: undefined;
	const driveAlerts = Object.values(alerts).filter(a => a.disk_id === currentId);

	return (
		<div className="sw-dd">
			<FleetSummary disks={disks} fleet={fleet} range={range} />
			{pinned ?? controls}

			{fleet && (
				<>
					<PageHeading title={`Drive power · ${rangeLabel(range, fleet.from)}`}>
						Hard drives SpinWatch monitors, not the whole NAS
					</PageHeading>
					<SystemPower disks={disks} fleet={fleet} />
				</>
			)}

			<PageHeading title="Per drive">Select a drive for its timeline, power and settings</PageHeading>
			<FleetStrip disks={disks} power={fleetById} selected={currentId} onSelect={select} />

			{current && (
				<section className="sw-dd__detail" aria-label="Selected drive">
					<DriveHead disk={current} now={shown?.now ?? null} nowSec={nowSec} />
					{shown ? (
						<DriveTimeline
							power={shown}
							range={range}
							wakes={range === 'day' ? wakes : null}
							activity={range === 'day' ? activity : null}
							unsupported={current.current_tier === 'unsupported'}
						/>
					) : (
						<div className="sw-dd__loading">Loading…</div>
					)}
					{shown && <PowerSection power={shown} range={range} />}
					<IoAttribution key={`${current.id}:${range}`} diskId={current.id} range={range} nowSec={fetchSec} />
					<div className="sw-dd__panels">
						<InspectionPanel inspection={inspected} disk={current} />
						<div className="sw-dd__panels-side">
							<PowerConfigPanel inspection={inspected} />
							<IdentityPanel disk={current} createdAt={createdAt} />
							<AlertsPanel alerts={driveAlerts} inspection={inspected} />
							<NotesPanel disk={current} />
						</div>
					</div>
				</section>
			)}
		</div>
	);
}
