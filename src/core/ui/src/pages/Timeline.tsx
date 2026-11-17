import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Stats } from '../api';
import { useShallow } from 'zustand/shallow';
import { useStore, selectDrives, selectPoolStatus } from '../store';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { poolSections } from '../components/timeline/lib/pools';
import { fleetAsleepPct } from '../components/timeline/lib/stateSeries';
import { useSeries } from '../components/timeline/hooks/useSeries';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { StatPill } from '../components/ui/StatPill';

const TIMELINE_GROUP = 'timeline';

export default function Timeline() {
	const drives = useStore(useShallow(selectDrives));
	const poolStatus = useStore(selectPoolStatus);
	const [stats, setStats] = useState<Stats | null>(null);

	const sections = useMemo(() => poolSections(drives), [drives]);
	// The Unknown bucket is a card, not a pool — counting it as one would report a
	// pool the system doesn't have.
	const poolCount = sections.filter(s => s.isPool).length;

	// Per-drive history is the whole point of this page — expand every pool by
	// default. `now` comes back from the loader: it is the instant the data on
	// screen describes, so the now-marker never runs ahead of the bars.
	const now = useTimelineData(drives, TIMELINE_GROUP);

	useEffect(() => {
		api
			.getStats()
			.then(setStats)
			.catch(() => {});
	}, []);

	// Its own last 24h from the tile cache, not whatever window the loader holds (#467).
	const last24h = useSeries(drives, now - 24 * HOUR, now);
	const asleep24h = useMemo(() => fleetAsleepPct(last24h, { start: now - 24 * HOUR, end: now }, now), [last24h, now]);
	// Attached drives only. A pulled drive keeps its open membership (#60), so
	// counting rows here advertised hardware the machine no longer has (#286).
	const driveCount = drives.filter(d => d.present !== false).length;

	return (
		<div>
			<div className="sw-stat-row sw-stat-row--3">
				<StatPill
					label="WAKE EVENTS · 24H"
					value={String(stats?.wakes_24h ?? 0)}
					tone={(stats?.wakes_24h ?? 0) > 100 ? 'warn' : undefined}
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

			{drives.length === 0 ? (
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
								health={poolStatus[s.key]?.health ?? null}
								statusText={poolStatus[s.key]?.status_text ?? null}
								group={TIMELINE_GROUP}
								now={now}
								activePreset="24h"
								defaultOpen
							/>
						))}
					</div>
				</TimelineGroupProvider>
			)}
		</div>
	);
}
