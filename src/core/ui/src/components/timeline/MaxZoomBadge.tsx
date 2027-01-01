import { MIN_SPAN } from './lib/timeWindow';

export function MaxZoomBadge({ span }: { span: number }) {
	if (span > MIN_SPAN * 1.01) return null;
	return (
		<span
			data-testid="max-zoom"
			title="Fully zoomed in"
			style={{
				border: '1px solid var(--ink-3)',
				borderRadius: 2,
				padding: '0 5px',
				fontSize: 9,
				letterSpacing: '0.08em',
				color: 'var(--fg-2)',
			}}
		>
			MAX ZOOM
		</span>
	);
}
