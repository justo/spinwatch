import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Stats, Disk } from '../api';
import { useShallow } from 'zustand/shallow';
import { useStore, selectDrives } from '../store';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { fleetAsleepPct } from '../components/timeline/tracks/powerStatePalette';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { StatPill } from '../components/ui/StatPill';

const TIMELINE_GROUP = 'timeline';
const UNPOOLED = 'Unpooled';

function poolsOf(drives: Disk[]): [string, Disk[]][] {
	const m = new Map<string, Disk[]>();
	for (const d of drives) {
		const key = d.pool ?? UNPOOLED;
		const bucket = m.get(key);
		if (bucket) bucket.push(d);
		else m.set(key, [d]);
	}
	return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

export default function Timeline() {
	const drives = useStore(useShallow(selectDrives));
	const historyMap = useStore(s => s.history);
	const [stats, setStats] = useState<Stats | null>(null);

	const pools = useMemo(() => poolsOf(drives), [drives]);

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

	const win24 = useMemo(() => ({ start: now - 24 * HOUR, end: now }), [now]);
	const asleep24h = useMemo(
		() =>
			fleetAsleepPct(
				drives.map(d => historyMap[d.serial ?? d.device]?.segments ?? []),
				win24,
				now,
			),
		[drives, historyMap, win24, now],
	);
	const driveCount = drives.length;

	return (
		<div>
			<div className="sw-stat-row" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
				<StatPill
					label="WAKE EVENTS · 24H"
					value={String(stats?.wakes_today ?? 0)}
					tone={(stats?.wakes_today ?? 0) > 100 ? 'warn' : undefined}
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
					{driveCount} drive{driveCount !== 1 ? 's' : ''} across {pools.length} pool{pools.length !== 1 ? 's' : ''} ·
					expand a pool for member disks
				</span>
			</div>

			{drives.length === 0 ? (
				<div className="loading">Waiting for drives…</div>
			) : (
				<TimelineGroupProvider>
					<div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
						{pools.map(([name, ds]) => (
							<PoolTimelinePanel
								key={name}
								pool={name}
								drives={ds}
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
