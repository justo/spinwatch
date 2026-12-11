import type { ReactNode } from 'react';

type Tone = 'ok' | 'warn' | 'alert' | 'info' | 'neutral';

interface BadgeProps {
	tone?: Tone;
	/** Replaces the tone dot. */
	icon?: ReactNode;
	children: ReactNode;
}

export function Badge({ tone = 'neutral', icon, children }: BadgeProps) {
	return (
		<span className={'sw-badge sw-badge--' + tone}>
			{icon ?? (tone !== 'neutral' && <span className="sw-badge-dot" />)}
			{children}
		</span>
	);
}
