import { Link, NavLink } from 'react-router';
import { useDaemonStatus } from '../hooks/useDaemonStatus';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { useAuth } from '../hooks/useAuth';
import { useSystemChangesEnabled } from '../hooks/useSystemChangesEnabled';
import spinwatchIcon from '../assets/spinwatch-icon.svg';
import { useState } from 'react';
import { useStore } from '../store';
import { selectHasSettingsEdits } from '../store/settingsSlice';

type IconName =
	| 'dashboard'
	| 'power'
	| 'timeline'
	| 'inspection'
	| 'changes'
	| 'markers'
	| 'events'
	| 'processes'
	| 'models'
	| 'settings'
	| 'system'
	| 'logs'
	| 'debug';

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

const NAV_SECTIONS: { title: string; items: NavEntry[] }[] = [
	{
		title: 'Monitor',
		items: [
			{ to: '/', label: 'Dashboard', icon: 'dashboard', end: true },
			{ to: '/power', label: 'Power', icon: 'power' },
			{ to: '/timeline', label: 'Timeline', icon: 'timeline' },
			{ to: '/events', label: 'Events', icon: 'events' },
			{ to: '/processes', label: 'Processes', icon: 'processes' },
		],
	},
	{
		title: 'Investigate',
		items: [
			{ to: '/inspection', label: 'Sleep inspection', icon: 'inspection' },
			{ to: '/markers', label: 'Change markers', icon: 'markers' },
		],
	},
	{
		title: 'Manage',
		items: [
			{ to: '/models', label: 'Drive models', icon: 'models' },
			{ to: '/system', label: 'System', icon: 'system' },
			{ to: '/changes', label: 'System Patches', icon: 'changes' },
			{ to: '/settings', label: 'Settings', icon: 'settings' },
		],
	},
	{
		title: 'Troubleshoot',
		items: [
			{ to: '/logs', label: 'Logs', icon: 'logs' },
			{ to: '/debug', label: 'Debug', icon: 'debug' },
		],
	},
];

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
			{name === 'power' && <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />}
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
			{/* A flag planted on a line: a moment marked, with history either side. */}
			{name === 'markers' && (
				<>
					<line x1="3" y1="20" x2="21" y2="20" />
					<line x1="8" y1="20" x2="8" y2="4" />
					<path d="M8 4h9l-2 3 2 3H8" />
				</>
			)}
			{/* A list of moments, each a dot: distinct from the log page's document. */}
			{name === 'events' && (
				<>
					<circle cx="5" cy="6" r="1.5" />
					<circle cx="5" cy="12" r="1.5" />
					<circle cx="5" cy="18" r="1.5" />
					<path d="M10 6h11M10 12h11M10 18h11" />
				</>
			)}
			{name === 'processes' && (
				<>
					<rect x="6" y="6" width="12" height="12" rx="1" />
					<path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
				</>
			)}
			{/* A platter and its head arm. */}
			{name === 'models' && (
				<>
					<rect x="4" y="2" width="16" height="20" rx="1.5" />
					<circle cx="12" cy="10" r="5" />
					<path d="M12 10h.01M16 19l-3.5-6" />
				</>
			)}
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

function NavItem({
	to,
	label,
	icon,
	end,
	unsaved,
	onNavigate,
}: NavEntry & { unsaved?: boolean; onNavigate?: () => void }) {
	return (
		<NavLink
			to={to}
			end={end}
			onClick={onNavigate}
			className={({ isActive }) => 'sw-nav-item' + (isActive ? ' is-active' : '')}
		>
			<NavIcon name={icon} />
			{label}
			{unsaved && (
				<span className="sw-unsaved-dot" title="Unsaved changes">
					<span className="sw-visually-hidden">, unsaved changes</span>
				</span>
			)}
		</NavLink>
	);
}

export function Sidebar({ open = false, inert = false, onNavigate }: SidebarProps) {
	const { data: status, error: statusError } = useDaemonStatus();
	const online = status?.online === true;
	const { data: sysInfo } = useSystemInfo();
	const [signingOut, setSigningOut] = useState(false);
	const { status: authStatus, logout } = useAuth();
	const changes = useSystemChangesEnabled();
	const unsavedSettings = useStore(selectHasSettingsEdits);
	const showSignOut = authStatus?.authenticated ?? false;

	return (
		<aside id="sw-nav" aria-label="Main" inert={inert} className={'sw-sidebar' + (open ? ' is-open' : '')}>
			<Link to="/" className="sw-brand" aria-label="SpinWatch dashboard" onClick={onNavigate}>
				<img className="sw-brand-icon" src={spinwatchIcon} alt="" width={30} height={30} />
				<div>
					<div className="sw-wordmark">
						<span>spin</span>
						<span className="sw-wordmark-accent">watch</span>
					</div>
					<div className="sw-tagline">disk sleep monitor</div>
				</div>
			</Link>

			<nav className="sw-nav">
				{NAV_SECTIONS.map(section => (
					<div key={section.title} className="sw-nav-section">
						<div className="sw-nav-heading">{section.title}</div>
						{section.items
							.filter(item => item.to !== '/changes' || changes === true)
							.map(item => (
								<NavItem
									key={item.to}
									{...item}
									unsaved={item.to === '/settings' && unsavedSettings}
									onNavigate={onNavigate}
								/>
							))}
					</div>
				))}
			</nav>

			<div className="sw-sidebar-foot">
				{sysInfo?.hostname && <div className="sw-host-line">{sysInfo.hostname}</div>}
				{sysInfo && (
					<a
						className="sw-host-line sw-host-line--dim sw-version-link"
						href="https://github.com/justo/spinwatch"
						target="_blank"
						rel="noreferrer"
					>
						spinwatch {sysInfo.app_version} ({sysInfo.app_commit})
					</a>
				)}
				<div className="sw-status-row">
					<NavLink to="/logs" className="sw-probe-link" onClick={onNavigate}>
						<span className={'sw-live-dot' + (online ? '' : ' is-offline')} />
						{statusError
							? status
								? 'probe status stale'
								: 'probe status unavailable'
							: online
								? 'probe connected'
								: 'probe unreachable'}
					</NavLink>
					{showSignOut && (
						<button
							type="button"
							className="sw-btn sw-btn--ghost sw-signout"
							title={authStatus?.user ? `Signed in as ${authStatus.user}` : undefined}
							disabled={signingOut}
							onClick={async () => {
								setSigningOut(true);
								try {
									await logout();
									onNavigate?.();
								} finally {
									setSigningOut(false);
								}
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
