import type { CSSProperties, ReactNode } from 'react';
import { Button } from './Button';

export function ActionError({
	children,
	className = 'sw-set-status sw-set-status--alert',
	style,
}: {
	children: ReactNode;
	className?: string;
	style?: CSSProperties;
}) {
	return (
		<span className={className} style={style} role="alert">
			{children}
		</span>
	);
}

export function RequestError({
	children,
	retry,
	stale = false,
	pending = false,
}: {
	children: ReactNode;
	retry: () => void;
	stale?: boolean;
	pending?: boolean;
}) {
	return (
		<div className="sw-request-error">
			{stale ? (
				<p role="status">{children} Showing last loaded data.</p>
			) : (
				<ActionError className="sw-request-error__message">{children}</ActionError>
			)}
			<Button type="button" variant="ghost" onClick={retry} disabled={pending}>
				Retry
			</Button>
		</div>
	);
}
