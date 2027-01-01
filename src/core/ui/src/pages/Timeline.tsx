import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useShallow } from 'zustand/shallow';
import { useStore, selectDrives, selectPoolStatus, selectView } from '../store';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { poolSections } from '../components/timeline/lib/pools';
import { fleetAsleepPct } from '../components/timeline/lib/stateSeries';
import { useSeries } from '../components/timeline/hooks/useSeries';
import { HOUR, PRESETS } from '../components/timeline/lib/timeWindow';
import { StatPill } from '../components/ui/StatPill';
import { RequestError } from '../components/ui/RequestError';
import { readPref, writePref } from '../hooks/useBrowserPref';
import { useRequest } from '../hooks/useRequest';
import { useDriveList } from '../hooks/useDriveList';

const TIMELINE_GROUP = 'timeline';
const PRESET_PREF = 'timeline:preset';

const parsePreset = (raw: unknown) => PRESETS.find(p => p.key === raw)?.key ?? '24h';

export default function Timeline() {
	const drives = useStore(useShallow(selectDrives));
	const driveList = useDriveList();
	const poolError = useStore(s => s.poolStatusError);
	const poolStatus = useStore(selectPoolStatus);
	const stats = useRequest(api.getStats);

	const sections = useMemo(() => poolSections(drives), [drives]);
	// The Unknown bucket is a card, not a pool — counting it as one would report a
	// pool the system doesn't have.
	const poolCount = sections.filter(s => s.isPool).length;

	// Per-drive history is the whole point of this page — expand every pool by
	// default. `now` comes back from the loader: it is the instant the data on
	// screen describes, so the now-marker never runs ahead of the bars.
	const [initialPreset] = useState(() => readPref(PRESET_PREF, parsePreset));
	const history = useTimelineData(drives, TIMELINE_GROUP, initialPreset);
	const { now } = history;

	// A hand-zoomed window has no preset and is not remembered.
	const preset = useStore(s => selectView(TIMELINE_GROUP)(s)?.preset);
	useEffect(() => {
		if (preset) writePref(PRESET_PREF, preset);
	}, [preset]);

	// Its own last 24h from the tile cache, not whatever window the loader holds (#467).
	const last24h = useSeries(drives, now - 24 * HOUR, now);
	const asleep24h = useMemo(() => fleetAsleepPct(last24h, { start: now - 24 * HOUR, end: now }, now), [last24h, now]);
	// Attached drives only. A pulled drive keeps its open membership (#60), so
	// counting rows here advertised hardware the machine no longer has (#286).
	const driveCount = drives.filter(d => d.present !== false).length;

	return (
		<div>
			{driveList.error && (
				<RequestError retry={driveList.retry} pending={driveList.pending} stale={driveList.loaded}>
					{driveList.error}
				</RequestError>
			)}
			{poolError && !driveList.error && (
				<RequestError retry={driveList.retry} pending={driveList.pending} stale={Object.keys(poolStatus).length > 0}>
					Could not load SSD counts.
				</RequestError>
			)}
			{stats.error && (
				<RequestError retry={stats.retry} pending={stats.pending} stale={!!stats.data}>
					Could not load timeline statistics.
				</RequestError>
			)}
			<div className="sw-stat-row sw-stat-row--3">
				<StatPill
					label="WAKE EVENTS · 24H"
					value={stats.data ? String(stats.data.wakes_24h) : '—'}
					tone={(stats.data?.wakes_24h ?? 0) > 100 ? 'warn' : undefined}
				/>
				<StatPill
					label="ASLEEP · 24H"
					value={asleep24h == null ? '—' : String(asleep24h)}
					unit={asleep24h == null ? undefined : '% spun down'}
				/>
				<StatPill label="DRIVES MONITORED" value={String(driveCount).padStart(2, '0')} />
			</div>

			<div className="tlx-toolbar">
				<span className="eyebrow">PER-DRIVE HISTORY</span>
				<span className="tlx-toolbar-meta">
					{driveCount} drive{driveCount !== 1 ? 's' : ''} across {poolCount} pool{poolCount !== 1 ? 's' : ''} · expand a
					pool for member disks
				</span>
			</div>

			{history.error && (
				<RequestError retry={history.retry} pending={history.pending} stale={history.stale}>
					Could not load timeline history.
				</RequestError>
			)}
			{history.annotationsStale && !history.error && (
				<RequestError retry={history.retry} pending={history.pending} stale>
					Could not refresh timeline annotations.
				</RequestError>
			)}
			{(driveList.error && !driveList.loaded) || (history.error && !history.stale) ? null : drives.length === 0 ? (
				<div className="loading">Waiting for drives…</div>
			) : (
				<TimelineGroupProvider>
					<div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
						{sections.map(s => (
							<PoolTimelinePanel
								key={s.key}
								pool={s.key}
								label={s.label}
								drives={s.drives}
								isPool={s.isPool}
								group={TIMELINE_GROUP}
								now={now}
								activePreset={initialPreset}
								defaultOpen
							/>
						))}
					</div>
				</TimelineGroupProvider>
			)}
		</div>
	);
}
