import { useEffect, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { useTimeFormat } from '../../hooks/useTimeFormat';
import { DashboardSettingsButton } from '../dashboard/DashboardSettingsDrawer';

interface ScreenMeta {
	title: string;
	subtitle: string;
	group?: string;
}

const SCREENS: Record<string, ScreenMeta> = {
	'/': { title: 'Dashboard', subtitle: 'Drive power overview' },
	'/power': { title: 'Power', subtitle: 'Per-drive draw, standby and IO' },
	'/timeline': { title: 'Timeline', subtitle: '24-hour power history' },
	'/inspection': { title: 'Sleep inspection', subtitle: 'What could keep a pool awake' },
	'/changes': { title: 'System Patches', subtitle: 'Fixes for drives that will not sleep' },
	'/settings': { title: 'Settings', subtitle: 'Polling, platform & data' },
	'/models': { title: 'Drives', subtitle: 'TrueNAS settings and drive database' },
	'/system': { title: 'System', subtitle: 'Host, poll loop & probe compatibility' },
	'/logs': { title: 'Logs', subtitle: 'Live probe log', group: 'Probe' },
	'/events': { title: 'Events', subtitle: 'Wake events' },
	'/processes': { title: 'Processes', subtitle: 'Every process seen' },
	'/markers': { title: 'Change markers', subtitle: 'Before and after each change' },
	'/debug': { title: 'Debug', subtitle: 'eBPF capture health', group: 'Dev' },
};

// A detail route carries an id, which the exact map cannot hold — and which
// says what is below it: a number is a process, `<source>:<name>` a cause.
const DETAIL_PREFIX = '/processes/';

function detailScreen(pathname: string): ScreenMeta | undefined {
	if (pathname.startsWith('/markers/')) return SCREENS['/markers'];
	if (pathname.startsWith('/power/')) return SCREENS['/power'];
	if (!pathname.startsWith(DETAIL_PREFIX)) return undefined;
	const id = pathname.slice(DETAIL_PREFIX.length);
	return {
		title: 'Processes',
		subtitle: /^\d+$/.test(id) || id.startsWith('name/') ? 'Process detail' : 'Cause detail',
	};
}

const FALLBACK: ScreenMeta = { title: 'SpinWatch', subtitle: 'Disk sleep monitor' };

function formatClock(d: Date, hour12: boolean): string {
	const p = (n: number) => String(n).padStart(2, '0');
	const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12 });
	const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
	return `${time} · ${date}`;
}

function useLocalClock(hour12: boolean): string {
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const id = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(id);
	}, []);
	return formatClock(now, hour12);
}

// Shown in place of the dashboard's own heading when the probe failed its host
// checks (#33) — the route is still "/", but "Drive power overview" over a list
// of broken dependencies is a heading for a page that isn't there.
const DIAGNOSTICS_SCREEN: ScreenMeta = { title: 'Dashboard', subtitle: 'Probe diagnostics' };

export function TopBar({
	actions,
	onMenuToggle,
	navOpen,
	diagnostics,
}: {
	actions?: ReactNode;
	onMenuToggle?: () => void;
	navOpen?: boolean;
	diagnostics?: boolean;
}) {
	const { pathname } = useLocation();
	const screen =
		diagnostics && pathname === '/' ? DIAGNOSTICS_SCREEN : (SCREENS[pathname] ?? detailScreen(pathname) ?? FALLBACK);
	const { hour12 } = useTimeFormat();
	const clock = useLocalClock(hour12);
	const crumb = ['SpinWatch', screen.group, screen.title].filter(Boolean).join(' / ').toUpperCase();

	return (
		<header className="sw-topbar">
			<div className="sw-topbar-lead">
				{onMenuToggle && (
					<button
						type="button"
						className="sw-menu-btn"
						onClick={onMenuToggle}
						aria-label="Toggle navigation"
						aria-controls="sw-nav"
						aria-expanded={!!navOpen}
					>
						<svg
							width="18"
							height="18"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.75"
							strokeLinecap="round"
						>
							<line x1="3" y1="6" x2="21" y2="6" />
							<line x1="3" y1="12" x2="21" y2="12" />
							<line x1="3" y1="18" x2="21" y2="18" />
						</svg>
					</button>
				)}
				<div style={{ minWidth: 0 }}>
					<div className="eyebrow">{crumb}</div>
					<h1 className="sw-topbar-title">{screen.subtitle}</h1>
				</div>
			</div>
			<div className="sw-topbar-actions">
				{actions}
				<span className="sw-clock numeric">{clock}</span>
				{pathname === '/' && !diagnostics && <DashboardSettingsButton />}
			</div>
		</header>
	);
}
