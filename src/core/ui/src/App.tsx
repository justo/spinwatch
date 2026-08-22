import { useCallback, useEffect, useState, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, useLocation } from 'react-router';
import { Tooltip } from 'react-tooltip';
import { TimeFormatProvider } from './hooks/useTimeFormat';
import { AuthProvider, useAuth } from './hooks/useAuth';
import { useSseConnection } from './hooks/useSseConnection';
import { useStore } from './store';
import 'react-tooltip/dist/react-tooltip.css';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/ui/TopBar';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Events from './pages/Events';
import Drives from './pages/Drives';
import Timeline from './pages/Timeline';
import Settings from './pages/Settings';
import System from './pages/System';
import Debug from './pages/Debug';
import Logs from './pages/Logs';
import { ProbeDiagnostics, ProbeDiagnosticsBanner, useProbeCompat } from './components/ProbeDiagnostics';
import { IdentityPanel } from './components/IdentityPanel';
import { TimelineInteractionProvider, type TimelineEvent } from './components/timeline/hooks/useTimelineInteractions';
import { identityFromDatum, maintenanceFromDatum } from './components/timeline/lib/processSelection';

// The banner is redundant wherever the full report is already on screen — the
// dashboard (taken over) and System (its permanent home) — so it shows
// everywhere else and nowhere there.
function RouteBanner() {
	const { pathname } = useLocation();
	return pathname === '/' || pathname === '/system' ? null : <ProbeDiagnosticsBanner />;
}

// Dev-only component gallery for the design → code screenshot loop. Lazy +
// DEV-guarded so it is excluded from production builds.
const Preview = import.meta.env.DEV ? lazy(() => import('./pages/Preview')) : null;

// The signed-in application: live data wiring + router shell. Mounted only once
// auth has cleared, so the SSE stream and initial loads carry the session.
function AuthenticatedApp() {
	useSseConnection();
	const [navOpen, setNavOpen] = useState(false);
	const compat = useProbeCompat();
	useEffect(() => {
		useStore
			.getState()
			.loadDrives()
			.catch(() => {
				useStore.getState().setConnectionError('Failed to load drives');
			});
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
			});
			return;
		}
		const identityId = identityFromDatum(ev.datum);
		if (identityId !== null) useStore.getState().openIdentity(identityId);
	}, []);

	return (
		<BrowserRouter>
			<TimelineInteractionProvider onEmit={onTimelineEvent}>
				<div className="sw-app">
					<Sidebar open={navOpen} onNavigate={() => setNavOpen(false)} />
					<div className="sw-scrim" onClick={() => setNavOpen(false)} hidden={!navOpen} />
					<div className="sw-main">
						<TopBar onMenuToggle={() => setNavOpen(v => !v)} diagnostics={incompatible} />
						<div className="sw-content">
							{incompatible && <RouteBanner />}
							<Routes>
								<Route
									path="/"
									element={incompatible && compat ? <ProbeDiagnostics compat={compat} /> : <Dashboard />}
								/>
								<Route path="/drives" element={<Drives />} />
								<Route path="/timeline" element={<Timeline />} />
								<Route path="/settings" element={<Settings />} />
								<Route path="/system" element={<System />} />
								<Route path="/probe/logs" element={<Logs />} />
								{/* Unlisted routes — reachable by URL, not in nav */}
								<Route path="/events" element={<Events />} />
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
						</div>
					</div>
				</div>
				<IdentityPanel />
			</TimelineInteractionProvider>
			<Tooltip id="sw-timeline-tip" float style={{ fontSize: '12px', padding: '4px 8px', zIndex: 9999 }} />
		</BrowserRouter>
	);
}

// Decides between the login screen and the app. Renders nothing until the
// initial auth-status check resolves, to avoid a flash of either view.
function AuthGate() {
	const { status } = useAuth();
	if (status === null) return null;
	if (status.enabled && !status.authenticated) return <Login />;
	return <AuthenticatedApp />;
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
