const svgProps = {
	viewBox: '0 0 24 24',
	fill: 'none',
	stroke: 'currentColor',
	strokeLinecap: 'round',
	strokeLinejoin: 'round',
	'aria-hidden': true,
	focusable: 'false',
	style: { flexShrink: 0, display: 'inline-block' },
} as const;

export function CheckIcon({ size = 12 }: { size?: number }) {
	return (
		<svg {...svgProps} width={size} height={size} strokeWidth={3} data-icon="check">
			<path d="M20 6 9 17l-5-5" />
		</svg>
	);
}

export function WarningIcon({ size = 14 }: { size?: number }) {
	return (
		<svg {...svgProps} width={size} height={size} strokeWidth={2.2} data-icon="warning">
			<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
			<line x1="12" y1="9" x2="12" y2="13" />
			<line x1="12" y1="17" x2="12.01" y2="17" />
		</svg>
	);
}
