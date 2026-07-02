import type { ReactNode } from 'react';

interface CardProps {
	title: string;
	meta?: ReactNode;
	accent?: boolean;
	// Drop the body's default padding — for full-bleed content like tables that
	// carry their own edge spacing.
	flush?: boolean;
	children: ReactNode;
}

export function Card({ title, meta, accent, flush, children }: CardProps) {
	return (
		<section className={'sw-card' + (accent ? ' sw-card--accent' : '')}>
			<header className="sw-card__head">
				<span className="eyebrow">{title}</span>
				{meta != null && <span className="sw-card__meta">{meta}</span>}
			</header>
			<div className={'sw-card__body' + (flush ? ' sw-card__body--flush' : '')}>{children}</div>
		</section>
	);
}
