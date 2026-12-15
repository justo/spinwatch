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
	afterEach(() => useStore.getState().setConnectionError(null));

	test.each(['/', '/power', '/power/drives/3', '/timeline', '/events'])('shows on live page %s', path => {
		useStore.getState().setConnectionError('SSE connection interrupted');
		show(path);
		expect(screen.getByRole('status')).toHaveTextContent('Live updates are interrupted');
	});

	test.each(['/changes', '/settings', '/system', '/logs', '/processes/1'])('hidden on %s', path => {
		useStore.getState().setConnectionError('SSE connection interrupted');
		show(path);
		expect(screen.queryByRole('status')).toBeNull();
	});

	test('hidden while connected', () => {
		show('/');
		expect(screen.queryByRole('status')).toBeNull();
	});
});
