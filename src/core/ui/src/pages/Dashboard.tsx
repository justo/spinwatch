import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { Stats } from '../api';
import { Card } from '../components/ui/Card';
import { useStore, selectDrives, selectPoolStatus, selectAlertCounts } from '../store';
import { useShallow } from 'zustand/shallow';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { useNow } from '../hooks/useNow';
import { PoolTimelinePanel } from '../components/timeline/PoolTimelinePanel';
import { TimelineGroupProvider } from '../components/timeline/TimelineGroupProvider';
import { useTimelineData } from '../components/timeline/hooks/useTimelineData';
import { poolSections } from '../components/timeline/lib/pools';
import { fleetAsleepPct } from '../components/timeline/lib/stateSeries';
import { useSeries } from '../components/timeline/hooks/useSeries';
import { HOUR, presetWindow } from '../components/timeline/lib/timeWindow';
import { WakeCausesCard } from '../components/WakeCausesCard';
import { AlertList } from '../components/AlertList';
import { KnowledgeDigestCard } from '../components/KnowledgeDigestCard';
import { TierNoticeCard } from '../components/TierNoticeCard';
import { StatCards } from '../components/dashboard/StatCards';
import { DashboardSettingsDrawer } from '../components/dashboard/DashboardSettingsDrawer';
import { TrackConfigProvider } from '../components/timeline/TrackConfigContext';

const DASHBOARD_GROUP = 'dashboard';

export default function Dashboard() {
	const drives = useStore(useShallow(selectDrives));
	const poolStatus = useStore(selectPoolStatus);
	const alertCounts = useStore(useShallow(selectAlertCounts));
	const daemon = useDaemonStatus();
	const [stats, setStats] = useState<Stats | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [revision, setRevision] = useState(0);
	const settings = useStore(s => s.dashboard);
	const setDashboardTracks = useStore(s => s.setDashboardTracks);
	const setView = useStore(s => s.setView);
	const trackConfig = useMemo(
		() => ({ tracks: settings.tracks, setTrackConfig: setDashboardTracks }),
		[settings.tracks, setDashboardTracks],
	);

	const sections = useMemo(() => poolSections(drives), [drives]);
	const shown = useMemo(() => {
		const hidden = new Set(settings.hiddenPools);
		return sections.filter(s => !hidden.has(s.key));
	}, [sections, settings.hiddenPools]);
	const shownDrives = useMemo(() => shown.flatMap(s => s.drives), [shown]);

	// Page-level history loading for the shown pools' drives, against the shared dashboard
	// window. `now` comes back from the loader: it is the instant the data on screen
	// describes, so the now-marker never runs ahead of the bars.
	const now = useTimelineData(shownDrives, DASHBOARD_GROUP);

	// A changed default window applies at once; on mount the panels seed it themselves.
	const lastWindow = useRef(settings.window);
	useEffect(() => {
		if (lastWindow.current === settings.window) return;
		lastWindow.current = settings.window;
		setView(DASHBOARD_GROUP, { ...presetWindow(settings.window, now), preset: settings.window });
	}, [settings.window, now, setView]);

	useEffect(() => {
		void useStore.getState().syncDashboard();
	}, []);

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
		setRevision(r => r + 1);
	}

	// Absent drives are excluded from both halves: a drive that is not in the
	// machine is neither asleep nor awake, and counting it inflates the
	// denominator with hardware nobody can spin down (#286). A drive whose power
	// state is never read (#356) is out for the same reason.
	const attached = drives.filter(d => d.present !== false && d.current_tier !== 'unsupported');
	const sleeping = attached.filter(d => d.current_tier === 'sleep').length;
	const total = attached.length;
	// Refresh the fleet history even when no visible pool timeline is updating.
	const statsNow = useNow();
	const last24h = useSeries(drives, statsNow - 24 * HOUR, statsNow);
	const asleep24h = useMemo(
		() => fleetAsleepPct(last24h, { start: statsNow - 24 * HOUR, end: statsNow }, statsNow),
		[last24h, statsNow],
	);
	const online = daemon?.online ?? false;

	return (
		<div>
			<StatCards
				cards={settings.cards}
				drives={drives}
				stats={stats}
				sleeping={sleeping}
				total={total}
				asleep24h={asleep24h}
				revision={revision}
			/>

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
			) : shown.length === 0 ? (
				<div className="loading">Every pool is hidden in dashboard settings.</div>
			) : (
				<TrackConfigProvider value={trackConfig}>
					<TimelineGroupProvider>
						<div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
							{shown.map(s => (
								<PoolTimelinePanel
									// Keyed on the setting so turning it on or off re-opens or folds the panels.
									key={`${s.key}:${settings.expandPools}`}
									pool={s.key}
									label={s.label}
									drives={s.drives}
									isPool={s.isPool}
									health={poolStatus[s.key]?.health ?? null}
									statusText={poolStatus[s.key]?.status_text ?? null}
									group={DASHBOARD_GROUP}
									now={now}
									activePreset={settings.window}
									defaultOpen={settings.expandPools}
									trackMenu={false}
								/>
							))}
						</div>
					</TimelineGroupProvider>
				</TrackConfigProvider>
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

			<DashboardSettingsDrawer pools={sections} />
		</div>
	);
}
