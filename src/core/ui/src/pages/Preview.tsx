// Dev-only gallery of the app's components on fixtures: what the e2e suite drives and what
// scripts/design/screenshots.ts shoots by `data-shot`. App.tsx leaves it out of production builds
// and nothing links to it, so open /preview by hand.
import { useLayoutEffect } from 'react';
import { MemoryRouter } from 'react-router';
import { installFixtureApi } from '../preview/api';
import { registry } from '../preview/registry';
import { TIMELINE_STATE } from '../preview/timeline';
import { useStore } from '../store';

installFixtureApi();

export default function Preview() {
	useLayoutEffect(() => {
		useStore.setState(TIMELINE_STATE);
		void useStore.getState().loadDrives();
	}, []);
	return (
		<MemoryRouter initialEntries={['/preview']}>
			<div className="sw-content" style={{ height: '100dvh', padding: 24, background: 'var(--ink-0)' }}>
				<a href="/">Back to dashboard</a>
				{registry.map(group => (
					<section key={group.title} aria-label={group.title} style={{ marginBottom: 48 }}>
						<h2 style={{ marginBottom: 16 }}>{group.title}</h2>
						{group.cards.map(card => (
							<section key={card.key} aria-label={card.label} style={{ marginBottom: 32 }}>
								<div className="eyebrow" style={{ marginBottom: 8, color: 'var(--fg-3)' }}>
									{card.label} · {card.key}
								</div>
								<div data-shot={card.key} style={{ display: 'inline-block', padding: 16, background: 'var(--ink-0)' }}>
									{card.node}
								</div>
							</section>
						))}
					</section>
				))}
			</div>
		</MemoryRouter>
	);
}
