import { afterEach, describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { LiveInterruptedBanner } from './App';
import { useStore } from './store';

const show = (path: string) =>
	render(
		<MemoryRouter initialEntries={[path]}>
			<LiveInterruptedBanner />
		</MemoryRouter>,
	);

describe('LiveInterruptedBanner', () => {
	afterEach(() => {
		useStore.getState().setConnectionStatus('disconnected');
		useStore.getState().setConnectionStale(false);
	});

	test.each(['/', '/power', '/power/drives/3', '/timeline', '/events', '/models'])('shows on live page %s', path => {
		useStore.getState().setConnectionStale(true);
		show(path);
		expect(screen.getByRole('status')).toHaveTextContent(
			'Reconnecting… drive states, wakes and alerts may be out of date.',
		);
	});

	test.each(['/changes', '/settings', '/system', '/logs', '/processes/1'])('hidden on %s', path => {
		useStore.getState().setConnectionStale(true);
		show(path);
		expect(screen.queryByRole('status')).toBeNull();
	});

	test('hidden during a brief interruption', () => {
		useStore.getState().setConnectionStatus('connecting');
		show('/');
		expect(screen.queryByRole('status')).toBeNull();
	});
});
