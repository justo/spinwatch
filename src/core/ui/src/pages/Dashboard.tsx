import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Stats } from '../api';
import { StatPill } from '../components/ui/StatPill';
import { Card } from '../components/ui/Card';
import { useStore, selectDrives, selectPoolStatus, selectAlertCounts } from '../store';
import { useShallow } from 'zustand/shallow';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { poolSections } from '../components/timeline/lib/pools';
import { fleetAsleepPct } from '../components/timeline/lib/stateSeries';
import { useSeries } from '../components/timeline/hooks/useSeries';
import { HOUR } from '../components/timeline/lib/timeWindow';
import { WakeCausesCard } from '../components/WakeCausesCard';
import { AlertList } from '../components/AlertList';
import { KnowledgeDigestCard } from '../components/KnowledgeDigestCard';
import { TierNoticeCard } from '../components/TierNoticeCard';

const DASHBOARD_GROUP = 'dashboard';

export default function Dashboard() {
	const drives = useStore(useShallow(selectDrives));
	const poolStatus = useStore(selectPoolStatus);
	const alertCounts = useStore(useShallow(selectAlertCounts));
	const daemon = useDaemonStatus();
	const [stats, setStats] = useState<Stats | null>(null);
	const [refreshing, setRefreshing] = useState(false);

	const sections = useMemo(() => poolSections(drives), [drives]);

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

	// Absent drives are excluded from both halves: a drive that is not in the
	// machine is neither asleep nor awake, and counting it inflates the
	// denominator with hardware nobody can spin down (#286). A drive whose power
	// state is never read (#356) is out for the same reason.
	const attached = drives.filter(d => d.present !== false && d.current_tier !== 'unsupported');
	const sleeping = attached.filter(d => d.current_tier === 'sleep').length;
	const total = attached.length;
	// Its own last 24h from the tile cache, not whatever window the loader holds (#467).
	const last24h = useSeries(drives, now - 24 * HOUR, now);
	const asleep24h = useMemo(() => fleetAsleepPct(last24h, { start: now - 24 * HOUR, end: now }, now), [last24h, now]);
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
					value={String(stats?.wakes_24h ?? 0)}
					unit="pool wakes"
					tone={(stats?.wakes_24h ?? 0) > 0 ? 'warn' : undefined}
				/>
				<StatPill label="WAKE EVENTS · 7D" value={String(stats?.wakes_7d ?? 0)} unit="pool wakes" />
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
						{sections.map(s => (
							<PoolTimelinePanel
								key={s.key}
								pool={s.key}
								label={s.label}
								drives={s.drives}
								isPool={s.isPool}
								health={poolStatus[s.key]?.health ?? null}
								statusText={poolStatus[s.key]?.status_text ?? null}
								group={DASHBOARD_GROUP}
								now={now}
								activePreset="24h"
							/>
						))}
					</div>
				</TimelineGroupProvider>
			)}

			{/* Renders only when a knowledge-base change actually identified something. */}
			<div className="sw-dash-notices">
				<KnowledgeDigestCard />
				<TierNoticeCard />
			</div>

			{/* ── Secondary row: Wake causes + Alerts ── */}
			<div className="sw-grid-2" style={{ marginTop: 12 }}>
				<WakeCausesCard group={DASHBOARD_GROUP} />
				<Card title="ALERTS" meta={`${alertCounts.unacked} new · ${alertCounts.total} total`}>
					<AlertList />
				</Card>
			</div>
		</div>
	);
}
