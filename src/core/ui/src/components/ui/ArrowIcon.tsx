// A text arrow renders at a different weight and baseline in every mono font.
export function ArrowIcon({ dir = 'right', size = 10 }: { dir?: 'left' | 'right'; size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 12 12"
			fill="none"
			aria-hidden
			focusable="false"
			data-testid={`arrow-${dir}`}
			style={{
				flexShrink: 0,
				display: 'inline-block',
				verticalAlign: '-1px',
				transform: dir === 'left' ? 'scaleX(-1)' : undefined,
			}}
		>
			<path
				d="M1.5 6h8.5M7 3l3 3-3 3"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	);
}
