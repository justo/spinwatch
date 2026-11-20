import { NavLink } from 'react-router';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { useAuth } from '../hooks/useAuth';
import { useCapture } from '../hooks/useCapture';
import { useSystemChangesEnabled } from '../hooks/useSystemChangesEnabled';
import spinwatchIcon from '../assets/spinwatch-icon.svg';

type IconName =
	| 'dashboard'
	| 'drives'
	| 'timeline'
	| 'inspection'
	| 'changes'
	| 'markers'
	| 'events'
	| 'settings'
	| 'system'
	| 'logs'
	| 'debug'
	| 'capture';

interface NavEntry {
	to: string;
	label: string;
	icon: IconName;
	end?: boolean;
}

interface SidebarProps {
	/** Whether the off-canvas drawer is open (mobile only; ignored at desktop widths). */
	open?: boolean;
	/** Set while the drawer is closed, to keep the off-screen nav out of the tab order. */
	inert?: boolean;
	/** Called when a nav link is followed, so the parent can close the mobile drawer. */
	onNavigate?: () => void;
}

const MAIN_NAV: NavEntry[] = [
	{ to: '/', label: 'Dashboard', icon: 'dashboard', end: true },
	{ to: '/drives', label: 'Drives', icon: 'drives' },
	{ to: '/timeline', label: 'Timeline', icon: 'timeline' },
	{ to: '/inspection', label: 'Sleep inspection', icon: 'inspection' },
	// Next to Timeline: the same history, as a list of individual wakes rather
	// than a picture. It had no entry at all, so the page was reachable only by
	// drilling in from a drive or by typing the URL.
	{ to: '/events', label: 'Events', icon: 'events' },
	{ to: '/markers', label: 'Change markers', icon: 'markers' },
	{ to: '/settings', label: 'Settings', icon: 'settings' },
	{ to: '/system', label: 'System', icon: 'system' },
];

const LOGS_NAV: NavEntry = { to: '/logs', label: 'Logs', icon: 'logs' };

// Beside Sleep inspection, whose findings are its evidence; hidden by the Settings kill switch.
const CHANGES_NAV: NavEntry = { to: '/changes', label: 'Patches', icon: 'changes' };

// Shown only once a capture exists on disk (tools/replace-capture/capture.sh).
// A permanent entry for a one-off hardware operation would be dead weight in
// every install that never runs one; the page stays reachable by URL either way.
const CAPTURE_NAV: NavEntry = { to: '/capture', label: 'Capture', icon: 'capture' };

const DEBUG_NAV: NavEntry[] = [{ to: '/debug', label: 'Debug', icon: 'debug' }];

function NavIcon({ name }: { name: IconName }) {
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
			style={{ flexShrink: 0 }}
		>
			{name === 'dashboard' && <path d="M3 12 7 8l4 4 4-6 7 7M3 21h18" />}
			{name === 'drives' && (
				<>
					<rect x="3" y="5" width="18" height="14" rx="1" />
					<line x1="3" y1="9" x2="21" y2="9" />
					<line x1="3" y1="13" x2="21" y2="13" />
					<line x1="3" y1="17" x2="21" y2="17" />
				</>
			)}
			{name === 'timeline' && <path d="M3 12 L7 12 L9 7 L12 17 L15 9 L17 12 L21 12" />}
			{name === 'inspection' && (
				<>
					<circle cx="11" cy="11" r="6" />
					<line x1="15.5" y1="15.5" x2="21" y2="21" />
				</>
			)}
			{name === 'changes' && (
				<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z" />
			)}
			{/* A wake is a spin-up: the bolt reads as "something woke a drive", and
			    stays distinct from the log page's document. */}
			{/* A flag planted on a line: a moment marked, with history either side. */}
			{name === 'markers' && (
				<>
					<line x1="3" y1="20" x2="21" y2="20" />
					<line x1="8" y1="20" x2="8" y2="4" />
					<path d="M8 4h9l-2 3 2 3H8" />
				</>
			)}
			{name === 'events' && <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />}
			{name === 'settings' && (
				<>
					<circle cx="12" cy="12" r="3" />
					<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
				</>
			)}
			{name === 'system' && (
				<>
					<rect x="3" y="4" width="18" height="12" rx="1" />
					<line x1="8" y1="20" x2="16" y2="20" />
					<line x1="12" y1="16" x2="12" y2="20" />
				</>
			)}
			{name === 'logs' && (
				<>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<polyline points="14 2 14 8 20 8" />
					<line x1="16" y1="13" x2="8" y2="13" />
					<line x1="16" y1="17" x2="8" y2="17" />
					<polyline points="10 9 9 9 8 9" />
				</>
			)}
			{/* A record button: the page's whole question is whether it is still rolling. */}
			{name === 'capture' && (
				<>
					<circle cx="12" cy="12" r="9" />
					<circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
				</>
			)}
			{name === 'debug' && (
				<>
					<ellipse cx="12" cy="5" rx="9" ry="3" />
					<path d="M3 5v4c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
					<path d="M3 9v4c0 1.66 4.03 3 9 3s9-1.34 9-3V9" />
					<path d="M3 13v4c0 1.66 4.03 3 9 3s9-1.34 9-3v-4" />
				</>
			)}
		</svg>
	);
}

function NavItem({ to, label, icon, end, onNavigate }: NavEntry & { onNavigate?: () => void }) {
	return (
		<NavLink
			to={to}
			end={end}
			onClick={onNavigate}
			className={({ isActive }) => 'sw-nav-item' + (isActive ? ' is-active' : '')}
		>
			<NavIcon name={icon} />
			{label}
		</NavLink>
	);
}

export function Sidebar({ open = false, inert = false, onNavigate }: SidebarProps) {
	const status = useDaemonStatus();
	const online = status?.online === true;
	const sysInfo = useSystemInfo();
	const { status: authStatus, logout } = useAuth();
	// Polled slowly here: the sidebar only needs to know whether the entry exists.
	const capture = useCapture(60_000);
	const changes = useSystemChangesEnabled();
	const showSignOut = authStatus?.authenticated ?? false;

	return (
		<aside id="sw-nav" aria-label="Main" inert={inert} className={'sw-sidebar' + (open ? ' is-open' : '')}>
			<div className="sw-brand">
				<img className="sw-brand-icon" src={spinwatchIcon} alt="" width={30} height={30} />
				<div>
					<div className="sw-wordmark">
						<span>spin</span>
						<span className="sw-wordmark-accent">watch</span>
					</div>
					<div className="sw-tagline">disk sleep monitor</div>
				</div>
			</div>

			<nav className="sw-nav">
				{(changes === true ? MAIN_NAV.flatMap(e => (e.to === '/inspection' ? [e, CHANGES_NAV] : [e])) : MAIN_NAV).map(
					item => (
						<NavItem key={item.to} {...item} onNavigate={onNavigate} />
					),
				)}

				<div className="sw-probe-label">
					<span className={'sw-live-dot' + (online ? '' : ' is-offline')} />
					Probe
				</div>
				<NavItem {...LOGS_NAV} onNavigate={onNavigate} />
				{capture?.configured && <NavItem {...CAPTURE_NAV} onNavigate={onNavigate} />}

				<div className="sw-probe-label">Dev</div>
				{DEBUG_NAV.map(item => (
					<NavItem key={item.to} {...item} onNavigate={onNavigate} />
				))}
			</nav>

			<div className="sw-sidebar-foot">
				{sysInfo?.hostname && <div className="sw-host-line">{sysInfo.hostname}</div>}
				{sysInfo?.os_version && <div className="sw-host-line sw-host-line--dim">{sysInfo.os_version}</div>}
				{sysInfo && (
					<div className="sw-host-line sw-host-line--dim">
						spinwatch {sysInfo.app_version} ({sysInfo.app_commit})
					</div>
				)}
				<div className="sw-status-row">
					<NavLink to="/logs" className="sw-probe-link" onClick={onNavigate}>
						<span className={'sw-live-dot' + (online ? '' : ' is-offline')} />
						{online ? 'probe connected' : 'probe unreachable'}
					</NavLink>
					{showSignOut && (
						<button
							type="button"
							className="sw-btn sw-btn--ghost sw-signout"
							title={authStatus?.user ? `Signed in as ${authStatus.user}` : undefined}
							onClick={() => {
								// A failed request still signs this tab out (useAuth's finally); nothing to report.
								logout().catch(() => {});
								onNavigate?.();
							}}
						>
							sign out
						</button>
					)}
				</div>
			</div>
		</aside>
	);
}
