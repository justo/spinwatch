import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Stats, Disk } from '../api';
import { StatPill } from '../components/ui/StatPill';
import { Card } from '../components/ui/Card';
import { useStore, selectDrives, selectAlertCounts } from '../store';
import { useShallow } from 'zustand/shallow';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { fleetAsleepPct } from '../components/timeline/tracks/powerStatePalette';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { WakeCausesCard } from '../components/WakeCausesCard';
import { AlertList } from '../components/AlertList';
import { KnowledgeDigestCard } from '../components/KnowledgeDigestCard';

const DASHBOARD_GROUP = 'dashboard';
const UNPOOLED = 'Unpooled';

// Group the drive list into sorted [pool, drives] sections for the panel stack.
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

export default function Dashboard() {
	const drives = useStore(useShallow(selectDrives));
	const historyMap = useStore(s => s.history);
	const alertCounts = useStore(useShallow(selectAlertCounts));
	const daemon = useDaemonStatus();
	const [stats, setStats] = useState<Stats | null>(null);
	const [refreshing, setRefreshing] = useState(false);

	const pools = useMemo(() => poolsOf(drives), [drives]);

	// Page-level history loading for every drive, against the shared dashboard
	// window. `now` comes back from the loader: it is the instant the data on screen
	// describes, so the now-marker never runs ahead of the bars.
	const now = useTimelineData(drives, DASHBOARD_GROUP);

	useEffect(() => {
		api
			.getStats()
			.then(setStats)
			.catch(() => {});
	}, []);

	function pollNow() {
		setRefreshing(true);
		Promise.all([
			useStore
				.getState()
				.loadDrives()
				.catch(() => {}),
			api
				.getStats()
				.then(setStats)
				.catch(() => {}),
		]).finally(() => setRefreshing(false));
	}

	const sleeping = drives.filter(d => d.current_tier === 'sleep').length;
	const total = drives.length;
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
	const online = daemon?.online ?? false;

	return (
		<div>
			<div className="sw-stat-row">
				<StatPill label="ASLEEP NOW" value={`${sleeping} / ${total}`} unit="drives" />
				<StatPill
					label="ASLEEP · 24H"
					value={asleep24h == null ? '—' : String(asleep24h)}
					unit={asleep24h == null ? undefined : '% spun down'}
				/>
				<StatPill
					label="WAKE EVENTS · 24H"
					value={String(stats?.wakes_today ?? 0)}
					tone={(stats?.wakes_today ?? 0) > 100 ? 'warn' : undefined}
				/>
				<StatPill label="WAKE EVENTS · 7D" value={String(stats?.wakes_7d ?? 0)} />
			</div>

			{/* ── Drive state · one timeline panel per pool, synced as a group ── */}
			<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '0 2px 10px' }}>
				<span className="eyebrow" style={{ color: 'var(--accent)', letterSpacing: '0.12em' }}>
					DRIVE STATE
				</span>
				<div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
					<span className="sw-hero-poll">
						<span
							className="sw-live-dot"
							style={online ? undefined : { background: 'var(--fg-3)', animation: 'none' }}
						/>
						{online ? 'polling' : 'offline'}
					</span>
					<button className="sw-btn sw-btn--ghost" onClick={pollNow} disabled={refreshing}>
						↻ poll now
					</button>
				</div>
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
								group={DASHBOARD_GROUP}
								now={now}
								activePreset="24h"
							/>
						))}
					</div>
				</TimelineGroupProvider>
			)}

			{/* Renders only when a knowledge-base change actually identified something. */}
			<KnowledgeDigestCard />

			{/* ── Secondary row: Wake causes + Alerts ── */}
			<div className="sw-grid-2" style={{ marginTop: 12 }}>
				<WakeCausesCard />
				<Card title="ALERTS" meta={`${alertCounts.unacked} unacked · ${alertCounts.total} total`}>
					<AlertList />
				</Card>
			</div>
		</div>
	);
}
