import type { ButtonHTMLAttributes } from 'react';

interface CloseButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	'aria-label': string;
}

export function CloseButton({ className, ...rest }: CloseButtonProps) {
	return (
		<button
			type="button"
			className={'sw-close' + (className ? ' ' + className : '')}
			title={rest['aria-label']}
			{...rest}
		>
			<svg
				width="12"
				height="12"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={2}
				strokeLinecap="round"
				aria-hidden="true"
			>
				<path d="M18 6 6 18M6 6l12 12" />
			</svg>
		</button>
	);
}
