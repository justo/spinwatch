// Marks activity matched to a scheduled TrueNAS task (#236).
export function ClockIcon({ size = 10, title }: { size?: number; title?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 12 12"
			fill="none"
			aria-hidden={title ? undefined : true}
			role={title ? 'img' : undefined}
			focusable="false"
			data-testid="clock-icon"
			style={{ flexShrink: 0, display: 'inline-block', verticalAlign: '-1px' }}
		>
			{title && <title>{title}</title>}
			<circle cx="6" cy="6" r="4.7" stroke="currentColor" strokeWidth="1.3" />
			<path d="M6 3.3V6l1.9 1.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
		</svg>
	);
}
