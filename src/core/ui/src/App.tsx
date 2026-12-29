import { useCallback, useEffect, useState, lazy, Suspense, type ReactNode } from 'react';
import { api } from './api';
import { BrowserRouter, Navigate, Routes, Route, useLocation } from 'react-router';
import { Tooltip } from 'react-tooltip';
import { TouchTitles } from './components/TouchTitles';
import { TimeFormatProvider } from './hooks/useTimeFormat';
import { AuthProvider, useAuth } from './hooks/useAuth';
import { useSseConnection } from './hooks/useSseConnection';
import { useUnsavedSettingsWarning } from './hooks/useUnsavedSettingsWarning';
import { useMediaQuery, NAV_DRAWER_QUERY } from './hooks/useMediaQuery';
import { useStore } from './store';
import 'react-tooltip/dist/react-tooltip.css';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/ui/TopBar';
import Login from './pages/Login';
import { CreateAdmin, ConnectPlatform } from './pages/Setup';
import Dashboard from './pages/Dashboard';
import Events from './pages/Events';
import DriveModels from './pages/DriveModels';
import Drives, { LegacyPowerRedirect } from './pages/Drives';
import Timeline from './pages/Timeline';
import Settings from './pages/Settings';
import System from './pages/System';
import Debug from './pages/Debug';
import Logs from './pages/Logs';
import ProcessDetail, { ProcessGroupDetail } from './pages/ProcessDetail';
import Processes from './pages/Processes';
import Inspection from './pages/Inspection';
import SystemChanges from './pages/SystemChanges';
import ChangeMarkers from './pages/ChangeMarkers';
import { ProbeDiagnostics, ProbeDiagnosticsBanner, useProbeCompat } from './components/ProbeDiagnostics';
import { PlatformExpiryBanner } from './components/PlatformExpiryBanner';
import type { PlatformStatus } from './api';
import { IdentityPanel } from './components/IdentityPanel';
import { TimelineInteractionProvider, type TimelineEvent } from './components/timeline/hooks/useTimelineInteractions';
import {
	causeFromDatum,
	groupFromDatum,
	identityFromDatum,
	maintenanceFromDatum,
	sessionFromDatum,
} from './components/timeline/lib/processSelection';
import { useDetailHistory } from './hooks/useDetailHistory';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Card } from './components/ui/Card';
import { Button } from './components/ui/Button';
import { useRequest } from './hooks/useRequest';
import { RequestError } from './components/ui/RequestError';

// Only these pages draw data the live stream updates; elsewhere the notice is noise.
const LIVE_ROUTES = ['/', '/power', '/timeline', '/events', '/models'];

export function LiveInterruptedBanner() {
	const { pathname } = useLocation();
	const stale = useStore(s => s.connectionStale);
	const live = LIVE_ROUTES.some(r => pathname === r || (r !== '/' && pathname.startsWith(r + '/')));
	if (!stale || !live) return null;
	return (
		<div className="sw-request-error" role="status">
			Reconnecting… drive states, wakes and alerts may be out of date.
		</div>
	);
}

// The banner is redundant wherever the full report is already on screen — the
// dashboard (taken over) and System (its permanent home) — so it shows
// everywhere else and nowhere there.
function RouteBanner() {
	const { pathname } = useLocation();
	return pathname === '/' || pathname === '/system' ? null : <ProbeDiagnosticsBanner />;
}

// Without a boundary a render throw anywhere unmounts the whole tree and leaves a
// blank page (#254); here it costs the page, and the nav still works.
function RouteBoundary({ children }: { children: ReactNode }) {
	const { pathname } = useLocation();
	return (
		<ErrorBoundary
			resetKey={pathname}
			fallback={error => (
				<Card title="This page failed to render">
					<p>Something on this page hit an error. Other pages still work; reloading may clear it.</p>
					<pre className="sw-render-error">{error.message}</pre>
					<Button onClick={() => window.location.reload()}>Reload</Button>
				</Card>
			)}
		>
			{children}
		</ErrorBoundary>
	);
}

// Dev-only component gallery for the design → code screenshot loop. Lazy +
// DEV-guarded so it is excluded from production builds.
const Preview = import.meta.env.DEV ? lazy(() => import('./pages/Preview')) : null;

// The panel's history wiring needs the router, and the panel itself is rendered
// in places that have none (tests, the preview gallery), so it hangs here.
function DetailHistory() {
	useDetailHistory();
	return null;
}

// The signed-in application: live data wiring + router shell. Mounted only once
// auth has cleared, so the SSE stream and initial loads carry the session.
function AuthenticatedApp({ platform, platformError }: { platform: PlatformStatus | null; platformError?: ReactNode }) {
	useSseConnection();
	useUnsavedSettingsWarning();
	const [navOpen, setNavOpen] = useState(false);
	const isDrawer = useMediaQuery(NAV_DRAWER_QUERY);
	const { data: compat } = useProbeCompat();

	// A drawer that is open when the viewport grows back past the breakpoint
	// leaves the scrim covering a page whose sidebar is already docked.
	useEffect(() => {
		if (!isDrawer) setNavOpen(false);
	}, [isDrawer]);

	// Escape closes it, and the page behind it does not scroll under the scrim.
	useEffect(() => {
		if (!navOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') setNavOpen(false);
		};
		document.addEventListener('keydown', onKey);
		const prev = document.body.style.overflow;
		document.body.style.overflow = 'hidden';
		return () => {
			document.removeEventListener('keydown', onKey);
			document.body.style.overflow = prev;
		};
	}, [navOpen]);

	useEffect(() => {
		void useStore.getState().loadDrives();
	}, []);

	// A failed verdict replaces the dashboard, and only the dashboard. Every
	// other page stays reachable — the probe log viewer above all, since it is
	// where an operator looks next — but carries a banner so nothing there reads
	// as current. A null verdict (older probe, or no tick yet) changes nothing.
	const incompatible = compat?.ok === false;

	// Track element clicks land here rather than on a page, because the panel they
	// open is app-level: the same identity is reachable from the dashboard's
	// timeline, the Timeline page, the Events table and the Wake Causes card, and
	// only one of those is a timeline at all.
	const onTimelineEvent = useCallback((ev: TimelineEvent) => {
		if (ev.trackId !== 'process') return;
		// Maintenance first: it has no identity, so identityFromDatum would return
		// null and the bar would sit inert — which is what #210 set out to fix.
		const span = maintenanceFromDatum(ev.datum);
		if (span) {
			useStore.getState().openMaintenance({
				pool: span.pool,
				operation: span.operation,
				startedAt: span.startedAt,
				endedAt: span.endedAt,
				wokeDisk: !!span.wokeDisk,
				scheduled: span.scheduled ?? null,
			});
			return;
		}
		const cause = causeFromDatum(ev.datum);
		if (cause) {
			useStore.getState().openCause(cause);
			return;
		}
		const group = groupFromDatum(ev.datum);
		if (group) {
			useStore.getState().openGroup(group);
			return;
		}
		const identityId = identityFromDatum(ev.datum);
		if (identityId !== null)
			useStore.getState().openIdentity(identityId, { session: sessionFromDatum(ev.datum) ?? undefined });
	}, []);

	return (
		<BrowserRouter>
			<TimelineInteractionProvider onEmit={onTimelineEvent}>
				<div className="sw-app">
					{/* Off-canvas but still in the DOM, so without `inert` the tab order runs
					    through a nav that is not on screen. */}
					<Sidebar open={navOpen} inert={isDrawer && !navOpen} onNavigate={() => setNavOpen(false)} />
					<div className="sw-scrim" aria-hidden onClick={() => setNavOpen(false)} hidden={!navOpen} />
					<div className="sw-main">
						<div className="sw-topstack">
							<TopBar onMenuToggle={() => setNavOpen(v => !v)} navOpen={navOpen} diagnostics={incompatible} />
							{/* A page portals its own pinned controls here (the Power page's estimate and range bar). */}
							<div id="sw-subbar" />
						</div>
						<div className="sw-content">
							{incompatible && <RouteBanner />}
							<LiveInterruptedBanner />
							{platformError}
							<PlatformExpiryBanner platform={platform} />
							<RouteBoundary>
								<Routes>
									<Route
										path="/"
										element={incompatible && compat ? <ProbeDiagnostics compat={compat} /> : <Dashboard />}
									/>
									<Route path="/power" element={<Drives />} />
									<Route path="/power/drives/:id" element={<Drives />} />
									<Route path="/drives/:id?" element={<LegacyPowerRedirect />} />
									<Route path="/timeline" element={<Timeline />} />
									<Route path="/inspection" element={<Inspection />} />
									<Route path="/changes" element={<SystemChanges />} />
									<Route path="/settings" element={<Settings />} />
									<Route path="/models" element={<DriveModels />} />
									<Route path="/system" element={<System />} />
									<Route path="/logs" element={<Logs />} />
									{/* Probe-only until core logged there too (#34); kept for old links. */}
									<Route path="/probe/logs" element={<Navigate to="/logs" replace />} />
									{/* Unlisted routes — reachable by URL, not in nav */}
									<Route path="/events" element={<Events />} />
									<Route path="/markers" element={<ChangeMarkers />} />
									<Route path="/markers/:id" element={<ChangeMarkers />} />
									<Route path="/processes" element={<Processes />} />
									<Route path="/processes/:id" element={<ProcessDetail />} />
									<Route path="/processes/name/:name" element={<ProcessGroupDetail />} />
									<Route path="/debug" element={<Debug />} />
									{Preview && (
										<Route
											path="/preview"
											element={
												<Suspense fallback={null}>
													<Preview />
												</Suspense>
											}
										/>
									)}
								</Routes>
							</RouteBoundary>
						</div>
					</div>
				</div>
				<DetailHistory />
				<ShellDetailPanel />
			</TimelineInteractionProvider>
			<Tooltip id="sw-timeline-tip" float style={{ fontSize: '12px', padding: '4px 8px', zIndex: 9999 }} />
			<TouchTitles />
		</BrowserRouter>
	);
}

// The gallery renders its own drawer inside a card; a second, page-level one would
// cover the right of every other card.
function ShellDetailPanel() {
	return useLocation().pathname === '/preview' ? null : <IdentityPanel />;
}

// Renders nothing until the check resolves, to avoid a flash of the wrong view.
function AuthGate() {
	const { status, statusFailed, statusPending, refresh } = useAuth();
	if (statusFailed && !status?.authenticated)
		return (
			<div className="sw-login">
				<Card title="Sign in">
					<RequestError retry={refresh} pending={statusPending}>
						Could not check sign-in status.
					</RequestError>
				</Card>
			</div>
		);
	if (status === null) return null;
	if (status.setup_required) return <CreateAdmin />;
	if (!status.authenticated) return <Login />;
	return <PlatformGate />;
}

// Only two states reach step 2: no key, and a key the NAS rejected. Never
// `unreachable` or a failed read — middlewared restarts on every system update,
// and a blip must not bounce a working install back to setup (#243).
function PlatformGate() {
	const { data, error, pending, retry } = useRequest(api.getPlatformStatus);
	if (!data && !error) return null;
	const failed = error && (
		<RequestError retry={retry} pending={pending} stale={!!data}>
			Could not check the TrueNAS connection.
		</RequestError>
	);
	if (data && (data.credential === null || data.probe?.state === 'unauthenticated')) {
		return <ConnectPlatform onDone={retry} connectionError={failed} />;
	}
	return <AuthenticatedApp platform={data ?? null} platformError={failed} />;
}

export default function App() {
	return (
		<AuthProvider>
			<TimeFormatProvider>
				<AuthGate />
			</TimeFormatProvider>
		</AuthProvider>
	);
}
