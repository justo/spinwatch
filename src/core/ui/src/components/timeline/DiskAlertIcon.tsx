import { useShallow } from 'zustand/shallow';
import { selectDiskAlerts, useStore } from '../../store';

// Inline alerts about one drive, as a warning glyph whose tooltip carries the
// message. These never reach the alerts panel (surface 'inline').
export function DiskAlertIcon({ diskId }: { diskId: number }) {
	const alerts = useStore(useShallow(selectDiskAlerts(diskId)));
	if (alerts.length === 0) return null;
	const critical = alerts.some(a => a.severity === 'critical');
	const text = alerts.map(a => (a.detail ? `${a.title}\n${a.detail}` : a.title)).join('\n\n');
	return (
		<span
			data-testid="disk-alert-icon"
			role="img"
			aria-label={text}
			title={text}
			tabIndex={0}
			style={{
				display: 'inline-flex',
				flexShrink: 0,
				color: critical ? 'var(--alert)' : 'var(--warn)',
				cursor: 'help',
			}}
		>
			<svg
				width={12}
				height={12}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={2.2}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden
				focusable="false"
			>
				<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
				<line x1="12" y1="9" x2="12" y2="13" />
				<line x1="12" y1="17" x2="12.01" y2="17" />
			</svg>
		</span>
	);
}
